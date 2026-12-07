import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Outline, Unit } from './tailor';

/**
 * A resume the user wrote in LaTeX: the check an uploaded .tex must pass, the outline tailoring edits (its \item and
 * \resumeItem{...} bullets and a plain-paragraph summary), splicing the edits back into the document (preamble,
 * macros and every other byte stay as written), and compiling it.
 *
 * Security, in layers:
 *  1. latexProblem() rejects a document that uses file or shell primitives (\write18, \input, \openin, \pdfobj file,
 *     \includegraphics, ...), the packages built on them, or the ways of spelling a primitive without writing its name
 *     (\csname, ^^ escapes, \catcode, \scantokens, expl3). Over 100 KB is rejected too.
 *  2. pdflatex runs with shell escape off and kpathsea's paranoid file mode (openin_any=p, openout_any=p: no absolute
 *     paths, no "..", no dot files), in an empty temp dir, with a clean environment, killed after 20 s.
 *  3. In production it runs in its own container (src/latex-worker.ts, LATEX_URL): no secrets in its environment, no
 *     network, read-only, so a primitive that slips past 1 and 2 (\pdfobj file reads any path) has nothing to read.
 *     The API compiles in-process only with LATEX_LOCAL=1 (tests, development).
 */

export class RenderUnavailable extends Error {}
/** The document did not compile: `message` is the first TeX error, safe to show the user. */
export class LatexError extends Error {}

export const MAX_TEX = 100_000;

const DENIED = new Set([
  // shell, files, terminal
  'write', 'write18', 'immediate', 'openout', 'openin', 'read', 'readline', 'newwrite', 'newread', 'input', 'include',
  'InputIfFileExists', 'IfFileExists', '@input', '@@input', '@iinput', 'verbatiminput', 'VerbatimInput', 'BVerbatimInput',
  'LVerbatimInput', 'lstinputlisting', 'inputminted', 'includegraphics', 'includepdf', 'includestandalone', 'includesvg',
  'includeinkscape', 'pgfimage', 'pgfdeclareimage', 'adjustimage', 'adjincludegraphics', 'includemedia', 'attachfile',
  'textattachfile', 'embedfile', 'subfile', 'import', 'subimport', 'inputfrom', 'includefrom', 'CatchFileDef',
  'CatchFileEdef', 'ShellEscape', 'directlua', 'latelua', 'luaexec', 'luadirect', 'primitive',
  // building a control sequence from characters
  'csname', 'begincsname', 'lastnamedcs', 'scantokens', 'scantextokens', 'everyeof', 'catcode', 'lccode', 'uccode',
  'lowercase', 'uppercase', '@nameuse', '@namedef', 'UseName', 'UseExpandableName', 'ExpandArgs', 'csuse', 'csdef',
  'csgdef', 'csedef', 'csxdef', 'cslet', 'letcs', 'csletcs', 'ExplSyntaxOn', 'ProvidesExplPackage',
]);
// pdfTeX's \pdf... primitives read files without the paranoid check (\pdfobj file, \pdfximage, \pdfmapfile, ...):
// only these harmless ones are allowed.
const PDF_ALLOWED = new Set(['pdfgentounicode', 'pdfinfo', 'pdfpagewidth', 'pdfpageheight', 'pdfminorversion', 'pdfoutput',
  'pdfcompresslevel', 'pdfobjcompresslevel', 'pdfstringdef', 'pdfstringdefDisableCommands', 'pdfbookmark', 'pdfsuppresswarningpagegroup']);
const DENIED_PACKAGES = new Set(['shellesc', 'embedfile', 'attachfile', 'attachfile2', 'catchfile', 'bashful', 'minted', 'pythontex',
  'sagetex', 'gnuplottex', 'luacode', 'filecontents', 'newfile', 'import', 'subfiles', 'pdfpages', 'svg', 'epstopdf',
  'epstopdf-base', 'auto-pst-pdf', 'pstool', 'media9', 'movie15', 'navigator', 'memoize', 'standalone', 'write18']);
const DENIED_ENVS = /\\begin\s*\{\s*(filecontents\*?|VerbatimOut|verbatimwrite|luacode\*?|minted|pycode|sageblock|sagesilent|overpic)\s*\}/;
// Jake's resume and most templates derived from it load this for selectable, ATS-readable text.
const GLYPHTOUNICODE = /\\input\s*\{\s*glyphtounicode(?:\.tex)?\s*\}/g;

const lineOf = (tex: string, index: number) => tex.slice(0, index).split('\n').length;

/** Why an uploaded .tex cannot be used, or null. Checks the raw text, comments included: a comment is not always one. */
export function latexProblem(tex: string): string | null {
  if (tex.length > MAX_TEX) return 'The .tex file is over 100 KB.';
  if (tex.includes('\0')) return 'The file is not text.';
  if (!/\\documentclass/.test(tex) || !/\\begin\s*\{document\}/.test(tex) || !/\\end\s*\{document\}/.test(tex)) {
    return 'This is not a complete LaTeX document: it needs \\documentclass, \\begin{document} and \\end{document}.';
  }
  if (tex.includes('^^')) return `^^ character codes are not allowed (line ${lineOf(tex, tex.indexOf('^^'))}).`;
  const t = tex.replace(GLYPHTOUNICODE, (m) => ' '.repeat(m.length));
  for (const m of t.matchAll(/\\([A-Za-z@]+)/g)) {
    const name = m[1];
    if (DENIED.has(name) || (name.startsWith('pdf') && !PDF_ALLOWED.has(name))) {
      return `\\${name} is not allowed here (line ${lineOf(tex, m.index)}). Files, images and shell commands cannot be used in an uploaded resume.`;
    }
  }
  const env = DENIED_ENVS.exec(t);
  if (env) return `The ${env[1]} environment is not allowed (line ${lineOf(tex, env.index)}).`;
  for (const m of t.matchAll(/\\(?:usepackage|RequirePackage|documentclass)\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g)) {
    if (/[%\n]/.test(m[1])) return `A comment or line break inside a package name is not allowed (line ${lineOf(tex, m.index)}).`;
    const bad = m[1].split(',').map((s) => s.trim()).find((p) => DENIED_PACKAGES.has(p) || /[/\\.]/.test(p));
    if (bad) return `The package "${bad}" is not allowed (line ${lineOf(tex, m.index)}).`;
  }
  return null;
}

// ---------------------------------------------------------------- text

/** LaTeX to the plain text a reader sees: what the model and the grounding check work on. */
export function latexToText(tex: string): string {
  const body = tex.search(/\\begin\s*\{document\}/);
  return (body >= 0 ? tex.slice(body) : tex)
    .replace(/(^|[^\\])%.*$/gm, '$1')
    .replace(/\\(?:begin|end)\s*\{[^}]*\}(\[[^\]]*\])?/g, ' ')
    .replace(/\\href\s*\{[^}]*\}\s*\{([^}]*)\}/g, '$1')
    .replace(/\\\\(\[[^\]]*\])?/g, ' ')
    .replace(/\\([%&$#_{}])/g, '$1')
    .replace(/\\(?:textasciitilde|textasciicircum|textbackslash)\b\s*(\{\})?/g, ' ')
    .replace(/\\[A-Za-z@]+\*?(\[[^\]]*\])?/g, ' ')
    .replace(/[{}$]/g, ' ')
    .replace(/~/g, ' ')
    .replace(/---/g, '—')
    .replace(/--/g, '–')
    .replace(/\s+/g, ' ')
    .trim();
}

const ESC: Record<string, string> = {
  '\\': '\\textbackslash{}', '&': '\\&', '%': '\\%', $: '\\$', '#': '\\#', _: '\\_', '{': '\\{', '}': '\\}',
  '~': '\\textasciitilde{}', '^': '\\textasciicircum{}',
};
export const escapeLatex = (s: string) => s.replace(/[\\&%$#_{}~^]/g, (c) => ESC[c]);

// ---------------------------------------------------------------- outline and splice

interface Span { start: number; cStart: number; cEnd: number; end: number }
interface SkillLine {
  prefix: string;
  suffix: string;
  category: string;
  style: 'braced_colon' | 'colon_inside' | 'colon_outside' | 'plain';
  items: string[];
}
export interface SkillsSpan {
  start: number;
  end: number;
  categories: SkillLine[];
  seps: string[];
  defaultSep: string;
  flatSep: string;
  rawByKey: Map<string, string>;
}
export interface LatexOutline { outline: Outline; spans: Map<string, Span>; summary: Span | null; skillsSpan?: SkillsSpan | null }

/** Comments blanked to spaces, so every index still points at the same byte of the source. */
const maskComments = (tex: string) => tex.replace(/(^|[^\\](?:\\\\)*)(%.*)$/gm, (_m, pre, c) => pre + ' '.repeat(c.length));

function closingBrace(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '\\') { i++; continue; }
    if (s[i] === '{') depth++;
    else if (s[i] === '}' && --depth === 0) return i;
  }
  return -1;
}
const balanced = (s: string) => closingBrace(`{${s}}`, 0) === s.length + 1;

const SIMPLE = new Set([
  'textbf', 'textit', 'emph', 'underline', 'texttt', 'small', 'footnotesize', 'normalsize',
  'textsc', 'textrm', 'textsf', 'textsl', 'textmd', 'textup', 'bfseries', 'itshape', 'scshape',
  'rmfamily', 'sffamily', 'ttfamily', 'scriptsize', 'tiny', 'large', 'Large',
  'textbar', 'textbullet', 'textendash', 'textemdash', 'textasciitilde', 'textasciicircum',
  'textbackslash', 'textgreater', 'textless', 'textregistered', 'texttrademark', 'ldots', 'dots',
  'vspace', 'hspace', 'noindent', 'enquote', 'LaTeX', 'TeX',
]);
/** Whether a rewrite (plain text, escaped) can replace this content without losing markup: only inline styling. */
const simple = (content: string) =>
  [...content.matchAll(/\\([A-Za-z@]+)/g)].every((m) => SIMPLE.has(m[1])) && !/\$|\\\\/.test(content.replace(/\\\$/g, ''));

interface SecHeading { index: number; end: number; heading: string; level: 1 | 2 }
function findSections(masked: string, start: number, end: number): SecHeading[] {
  const out: SecHeading[] = [];
  const re = /\\(sub)?section\*?\s*(?:\[[^\]]*\])?\s*\{/g;
  re.lastIndex = start;
  for (let m = re.exec(masked); m && m.index < end; m = re.exec(masked)) {
    const open = m.index + m[0].length - 1;
    const close = closingBrace(masked, open);
    if (close < 0 || close >= end) continue;
    out.push({ index: m.index, end: close + 1, heading: masked.slice(open + 1, close), level: m[1] ? 2 : 1 });
    re.lastIndex = close + 1;
  }
  return out;
}

const SUMMARY_HEAD_RE = /^(?:(?:professional|profile|career|executive)\s+)?(?:summary|profile|objective|about(?:\s+me)?)$/i;
const SKILLS_HEAD_RE = /^(?:(?:technical|core|key|relevant|primary|programming)\s+)?(?:skills|competencies|technologies|tech\s+stack|tools(?:\s*&\s*technologies)?)$/i;
const skillKey = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

function splitTopLevelItems(raw: string): { items: string[]; sep: string } {
  // Detect primary delimiter outside braces: comma vs pipe/\textbar.
  let pipes = 0, commas = 0, depth = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\') {
      if (raw.slice(i).startsWith('\\textbar')) pipes++;
      i++;
      continue;
    }
    if (raw[i] === '{') depth++;
    else if (raw[i] === '}') depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      if (raw[i] === '|') pipes++;
      else if (raw[i] === ',') commas++;
    }
  }
  const usePipe = pipes > commas && pipes > 0;
  const parts: string[] = [];
  let cur = '';
  depth = 0;
  for (let i = 0; i < raw.length; i++) {
    if (usePipe && depth === 0 && raw.startsWith('\\textbar{}', i)) {
      parts.push(cur); cur = ''; i += 9; continue;
    }
    if (usePipe && depth === 0 && raw.startsWith('\\textbar', i) && !/[A-Za-z@]/.test(raw[i + 8] ?? '')) {
      parts.push(cur); cur = ''; i += 7; continue;
    }
    if (raw[i] === '\\') { cur += raw.slice(i, i + 2); i++; continue; }
    if (raw[i] === '{') depth++;
    else if (raw[i] === '}') depth = Math.max(0, depth - 1);
    else if (depth === 0 && (usePipe ? raw[i] === '|' : raw[i] === ',')) {
      parts.push(cur); cur = ''; continue;
    }
    cur += raw[i];
  }
  if (cur.trim()) parts.push(cur);
  const items = parts.map((p) => p.trim()).filter(Boolean);
  const sep = usePipe ? (raw.includes('\\textbar') ? ' \\textbar{} ' : ' | ') : ', ';
  return { items, sep };
}

function parseSkillsRegion(tex: string, start: number, end: number): { skills: string[]; span: SkillsSpan } | null {
  let cStart = start;
  let cEnd = end;
  while (cStart < cEnd && /\s/.test(tex[cStart])) cStart++;
  while (cEnd > cStart && /\s/.test(tex[cEnd - 1])) cEnd--;
  if (cStart >= cEnd) return null;

  const rawSlice = tex.slice(cStart, cEnd);
  // Split top-level lines separated by \\ (optionally with [..])
  const lines: string[] = [];
  const seps: string[] = [];
  let cur = '', depth = 0;
  for (let i = 0; i < rawSlice.length; i++) {
    if (rawSlice[i] === '{') { depth++; cur += rawSlice[i]; continue; }
    if (rawSlice[i] === '}') { depth = Math.max(0, depth - 1); cur += rawSlice[i]; continue; }
    if (depth === 0 && rawSlice[i] === '\\' && rawSlice[i + 1] === '\\') {
      const rest = rawSlice.slice(i + 2);
      const sepMatch = /^(\s*(?:\[[^\]]*\])?\s*)/.exec(rest);
      const sep = '\\\\' + (sepMatch ? sepMatch[1] : '');
      lines.push(cur);
      seps.push(sep);
      cur = '';
      i += sep.length - 1;
      continue;
    }
    if (rawSlice[i] === '\\') { cur += rawSlice.slice(i, i + 2); i++; continue; }
    cur += rawSlice[i];
  }
  if (cur.trim()) lines.push(cur);

  const rawByKey = new Map<string, string>();
  const categories: SkillLine[] = [];
  const allSkills: string[] = [];

  for (const line of lines) {
    const m1 = /^(\s*\\textbf\s*\{([^}]*)\}\s*\{\s*:\s*)([\s\S]*?)(\}\s*)$/.exec(line);
    const m2 = m1 ? null : /^(\s*\\textbf\s*\{([^}]*):\s*\}\s*)([\s\S]*)$/.exec(line);
    const m3 = m1 || m2 ? null : /^(\s*\\textbf\s*\{([^}]*)\}\s*:\s*)([\s\S]*)$/.exec(line);
    const m4 = m1 || m2 || m3 ? null : /^(\s*([A-Za-z][^:\\\n]{0,32}):\s+)([\s\S]*)$/.exec(line);
    const m = m1 ?? m2 ?? m3 ?? m4;
    if (m) {
      const prefix = m[1];
      const category = latexToText(m[2]).replace(/:\s*$/, '').trim();
      const body = m[3];
      const suffix = m1 ? m1[4] : '';
      const style: SkillLine['style'] = m1 ? 'braced_colon' : m2 ? 'colon_inside' : m3 ? 'colon_outside' : 'plain';
      const { items: rawItems } = splitTopLevelItems(body);
      const items: string[] = [];
      for (const rawItem of rawItems) {
        const plain = latexToText(rawItem);
        if (!plain) continue;
        const k = skillKey(plain);
        if (!rawByKey.has(k)) rawByKey.set(k, rawItem);
        items.push(plain);
        allSkills.push(plain);
      }
      categories.push({ prefix, suffix, category, style, items });
    }
  }

  if (categories.length > 0 && categories.length === lines.length) {
    const deduped = [...new Set(allSkills)];
    if (!deduped.length) return null;
    const defaultSep = seps[0] ?? ' \\\\\n ';
    return {
      skills: deduped,
      span: { start: cStart, end: cEnd, categories, seps, defaultSep, flatSep: ', ', rawByKey },
    };
  }

  // Flat list of skills (e.g. classic.tex or resumeToLatex)
  const { items: rawItems, sep: flatSep } = splitTopLevelItems(rawSlice.replace(/\\\\(\[[^\]]*\])?/g, ', '));
  const skills: string[] = [];
  for (const rawItem of rawItems) {
    const plain = latexToText(rawItem);
    if (!plain) continue;
    const k = skillKey(plain);
    if (!rawByKey.has(k)) rawByKey.set(k, rawItem);
    skills.push(plain);
  }
  const deduped = [...new Set(skills)];
  if (!deduped.length) return null;
  return {
    skills: deduped,
    span: { start: cStart, end: cEnd, categories: [], seps: [], defaultSep: ' \\\\\n ', flatSep, rawByKey },
  };
}

/** The bullets, skills and summary of a LaTeX resume, as an outline with each unit's place in the source. */
export function latexOutline(tex: string): LatexOutline {
  const masked = maskComments(tex);
  const bodyStart = masked.search(/\\begin\s*\{document\}/);
  const bodyEnd = masked.search(/\\end\s*\{document\}/);
  const body = { start: bodyStart, end: bodyEnd > bodyStart ? bodyEnd : masked.length };
  const sections = findSections(masked, body.start, body.end);

  // alone: an \item whose text runs into a nested list; it must not move without the list, so it never moves.
  let units: Array<Span & { fixed: boolean; text: string; alone?: boolean }> = [];
  const item = /\\resume(?:Sub)?Item\s*\{|\\item(?![A-Za-z@])/g;
  item.lastIndex = body.start;
  for (let m = item.exec(masked); m && m.index < body.end; m = item.exec(masked)) {
    let span: Span;
    let alone = false;
    if (m[0].startsWith('\\resume')) {
      const open = m.index + m[0].length - 1;
      const close = closingBrace(masked, open);
      if (close < 0) continue;
      span = { start: m.index, cStart: open + 1, cEnd: close, end: close + 1 };
      // \resumeItem{Title}{Description}: tailor the description while preserving {Title} verbatim.
      const next = /^\s*\{/.exec(masked.slice(close + 1));
      if (next) {
        const open2 = close + next[0].length;
        const close2 = closingBrace(masked, open2);
        if (close2 < 0) continue;
        span = { start: m.index, cStart: open2 + 1, cEnd: close2, end: close2 + 1 };
      }
      item.lastIndex = span.end;
    } else {
      let cStart = m.index + m[0].length;
      const label = /^\s*\[[^\]]*\]/.exec(masked.slice(cStart));
      if (label) cStart += label[0].length;
      const rest = masked.slice(cStart, body.end);
      const stop = rest.search(/\\item(?![A-Za-z@])|\\end\s*\{|\\begin\s*\{|\\resume[A-Za-z]*/);
      let cEnd = cStart + (stop < 0 ? rest.length : stop);
      alone = stop >= 0 && /^\\begin/.test(rest.slice(stop));
      while (cEnd > cStart && /\s/.test(masked[cEnd - 1])) cEnd--;
      const content = masked.slice(cStart, cEnd);
      if (!content.trim() || !balanced(content)) continue;
      span = { start: m.index, cStart, cEnd, end: cEnd };
    }
    const content = tex.slice(span.cStart, span.cEnd);
    const text = latexToText(content);
    if (!text) continue;
    units.push({ ...span, text, alone, fixed: !simple(masked.slice(span.cStart, span.cEnd)) });
  }

  // Skills section (0 or 1 item block like jake.tex, classic.tex, plain.tex, resumeToLatex).
  // Sections with 2+ \item units stay in `groups` so each categorized bullet can still be rewritten/reordered individually.
  let skills: string[] = [];
  let skillsSpan: SkillsSpan | null = null;
  const skillSecIdx = sections.findIndex((s) => SKILLS_HEAD_RE.test(latexToText(s.heading)));
  if (skillSecIdx >= 0) {
    const sec = sections[skillSecIdx];
    const nextSec = sections.slice(skillSecIdx + 1).find((s) => s.level <= sec.level);
    const secEnd = nextSec ? nextSec.index : body.end;
    const unitsInSkills = units.filter((u) => u.start >= sec.end && u.end <= secEnd);
    if (unitsInSkills.length <= 1) {
      const region = masked.slice(sec.end, secEnd);
      let regStart = sec.end;
      let regEnd = secEnd;
      let canParse = false;
      const itemWrap = /\\item\s*\{/.exec(region);
      if (itemWrap) {
        const open = sec.end + itemWrap.index + itemWrap[0].length - 1;
        const close = closingBrace(masked, open);
        if (close > open && close < secEnd) {
          regStart = open + 1;
          regEnd = close;
          canParse = true;
        }
      } else if (unitsInSkills.length === 1) {
        regStart = unitsInSkills[0].cStart;
        regEnd = unitsInSkills[0].cEnd;
        canParse = true;
      } else if (!/\\begin|\\resume/.test(region)) {
        canParse = true;
      }
      if (canParse) {
        const parsedSkills = parseSkillsRegion(tex, regStart, regEnd);
        if (parsedSkills) {
          skills = parsedSkills.skills;
          skillsSpan = parsedSkills.span;
          if (unitsInSkills.length === 1) {
            units = units.filter((u) => u !== unitsInSkills[0]);
          }
        }
      }
    }
  }

  const sectionAt = (i: number) => latexToText(sections.filter((s) => s.level === 1 && s.index < i).at(-1)?.heading ?? sections.filter((s) => s.index < i).at(-1)?.heading ?? '');
  const spans = new Map<string, Span>();
  const groups: Outline['groups'] = [];
  let prevEnd = body.start;
  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    const sameGroup = i > 0 && !u.alone && !units[i - 1].alone && masked.slice(units[i - 1].end, u.start).trim() === '';
    if (!sameGroup) {
      const lastSection = sections.filter((s) => s.index < u.start).at(-1);
      const from = Math.max(prevEnd, lastSection ? lastSection.end : 0);
      const context = latexToText(tex.slice(from, u.start)).slice(-100).trim();
      const section = sectionAt(u.start);
      groups.push({ id: `g${groups.length + 1}`, label: [section, context].filter(Boolean).join(': ') || 'Bullets', units: [] });
    }
    const g = groups[groups.length - 1];
    const id = `${g.id}.${g.units.length + 1}`;
    const unit: Unit = { id, text: u.text, ...(u.fixed ? { fixed: true } : {}) };
    g.units.push(unit);
    spans.set(id, u);
    prevEnd = u.end;
  }

  // A summary: the plain paragraph under a Summary / Profile / Objective / About heading.
  let summary: Span | null = null;
  let summaryText = '';
  let summaryFixed = false;
  const headIdx = sections.findIndex((s) => SUMMARY_HEAD_RE.test(latexToText(s.heading)));
  if (headIdx >= 0) {
    const head = sections[headIdx];
    const from = head.end;
    const nextSec = sections[headIdx + 1];
    const stopIdx = nextSec ? nextSec.index : body.end;
    const region = masked.slice(from, stopIdx);
    if (!/\\begin|\\item|\\resume/.test(region) && latexToText(region)) {
      const lead = region.length - region.trimStart().length;
      const trimmedEndStr = region.replace(/(?:\s*(?:\\\\(?:\[[^\]]*\])?|\\vspace\s*\{[^}]*\}))*\s*$/, '');
      const cStart = from + lead;
      const cEnd = from + trimmedEndStr.length;
      if (cEnd > cStart) {
        summary = { start: cStart, cStart, cEnd, end: cEnd };
        summaryText = latexToText(tex.slice(cStart, cEnd));
        summaryFixed = !simple(masked.slice(cStart, cEnd)) || !balanced(masked.slice(cStart, cEnd));
      }
    }
  }
  return { outline: { summary: summaryText, ...(summaryFixed ? { summaryFixed } : {}), skills, groups }, spans, summary, skillsSpan };
}

/** Inserts a space between a control word (e.g. \item) and leading letters so LaTeX never merges them into \itemWord. */
function spliceSafe(prefix: string, content: string): string {
  return /\\[A-Za-z@]+$/.test(prefix) && /^[A-Za-z@]/.test(content) ? `${prefix} ${content}` : prefix + content;
}

/** A rewrite as LaTeX: escaped, keeping a \small{...} wrapper and any bold/italic phrase that is still there. */
function rewriteContent(original: string, text: string): string {
  const wrap = /^(\s*\\(?:small|footnotesize)\s*\{)([\s\S]*)(\}\s*)$/.exec(original);
  if (wrap) return wrap[1] + rewriteContent(wrap[2], text) + wrap[3];
  const base = escapeLatex(text);
  const claimed: Array<{ start: number; end: number; macro: string; inner: string }> = [];
  for (const m of original.matchAll(/\\(textbf|textit|emph)\{((?:[^{}\\]|\\[%&$#_{}])+)\}/g)) {
    const phrase = escapeLatex(latexToText(m[2]));
    if (!phrase) continue;
    let searchFrom = 0;
    while (searchFrom <= base.length - phrase.length) {
      const at = base.indexOf(phrase, searchFrom);
      if (at < 0) break;
      const end = at + phrase.length;
      const overlaps = claimed.some((r) => at < r.end && end > r.start);
      if (!overlaps) {
        claimed.push({ start: at, end, macro: m[1], inner: phrase });
        break;
      }
      searchFrom = at + 1;
    }
  }
  claimed.sort((a, b) => a.start - b.start);
  let out = '';
  let pos = 0;
  for (const r of claimed) {
    out += base.slice(pos, r.start) + `\\${r.macro}{${r.inner}}`;
    pos = r.end;
  }
  out += base.slice(pos);
  return original.match(/^\s*/)![0] + out; // keep "\item Text" from becoming the undefined command "\itemText"
}

const KNOWN_ITEM_CMDS = new Set([
  'item', 'itemize', 'itemsep', 'itemindent', 'itemmargin', 'itemlabel', 'itemhook', 'itembox', 'itemautorefname',
]);

/**
 * Deterministic, syntax-safe repairs for known LaTeX mistakes (such as \itemLanguages produced when \item and plain text
 * were concatenated without whitespace). Respects comments and any macro defined in the document.
 */
export function applyDeterministicLatexFixes(tex: string, compileError?: string): string {
  const defined = new Set<string>(KNOWN_ITEM_CMDS);
  for (const m of tex.matchAll(/\\(?:newcommand|renewcommand|providecommand|DeclareRobustCommand|DeclareTextCommandDefault)\s*\*?\s*\{?\s*\\([A-Za-z@]+)/g)) {
    defined.add(m[1]);
  }
  for (const m of tex.matchAll(/\\(?:def|gdef|edef|xdef)\s*\\([A-Za-z@]+)/g)) {
    defined.add(m[1]);
  }
  const errorCmdMatch = compileError?.match(/Undefined control sequence[\s\S]{0,120}?\\(item[A-Za-z@]+)/i);
  const errorCmd = errorCmdMatch?.[1];

  return tex
    .split('\n')
    .map((line) => {
      // Split at first unescaped % so comments are preserved verbatim.
      let commentAt = -1;
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '\\') { i++; continue; }
        if (line[i] === '%') { commentAt = i; break; }
      }
      const code = commentAt >= 0 ? line.slice(0, commentAt) : line;
      const comment = commentAt >= 0 ? line.slice(commentAt) : '';
      const fixed = code.replace(/\\item([A-Za-z][A-Za-z0-9]*)/g, (full, tail: string) => {
        const name = `item${tail}`;
        if (defined.has(name)) return full;
        if (name === errorCmd || /^[A-Z]/.test(tail)) return `\\item ${tail}`;
        return full;
      });
      return fixed + comment;
    })
    .join('\n');
}

function renderSkillsSpan(span: SkillsSpan, skills: string[]): string {
  const fmt = (s: string) => span.rawByKey.get(skillKey(s)) ?? escapeLatex(s);
  if (!span.categories.length) {
    return skills.map(fmt).join(span.flatSep);
  }
  const catOf = new Map<string, number>();
  span.categories.forEach((c, idx) => {
    for (const item of c.items) catOf.set(skillKey(item), idx);
  });
  const buckets: string[][] = span.categories.map(() => []);
  const extra: string[] = [];
  for (const s of skills) {
    const idx = catOf.get(skillKey(s));
    if (idx !== undefined) buckets[idx].push(s);
    else extra.push(s);
  }
  if (extra.length) {
    // Place newly surfaced / added skills into a fitting catch-all category or append an Additional line in matching style.
    const catchAllIdx = span.categories.findIndex((c) => /\b(?:tools?|tech(?:nologies)?|frameworks?|platforms?|other|additional|skills)\b/i.test(c.category));
    if (catchAllIdx >= 0) {
      buckets[catchAllIdx].push(...extra);
    } else {
      const sample = span.categories[span.categories.length - 1];
      const indent = /^(\s*)/.exec(sample.prefix)?.[1] ?? '';
      const extraLine: SkillLine = {
        prefix: sample.style === 'braced_colon' ? `${indent}\\textbf{Additional}{: `
          : sample.style === 'colon_inside' ? `${indent}\\textbf{Additional:} `
          : sample.style === 'colon_outside' ? `${indent}\\textbf{Additional}: `
          : `${indent}Additional: `,
        suffix: sample.suffix,
        category: 'Additional',
        style: sample.style,
        items: extra,
      };
      const renderedLines = span.categories
        .map((c, idx) => (buckets[idx].length ? `${c.prefix}${buckets[idx].map(fmt).join(', ')}${c.suffix}` : null))
        .filter((l): l is string => l !== null);
      renderedLines.push(`${extraLine.prefix}${extra.map(fmt).join(', ')}${extraLine.suffix}`);
      let out = renderedLines[0];
      for (let i = 1; i < renderedLines.length; i++) {
        out += (span.seps[i - 1] ?? span.defaultSep) + renderedLines[i];
      }
      return out;
    }
  }
  const rendered = span.categories
    .map((c, idx) => (buckets[idx].length ? `${c.prefix}${buckets[idx].map(fmt).join(', ')}${c.suffix}` : null))
    .filter((l): l is string => l !== null);
  if (!rendered.length) return '';
  let out = rendered[0];
  for (let i = 1; i < rendered.length; i++) {
    out += (span.seps[i - 1] ?? span.defaultSep) + rendered[i];
  }
  return out;
}

/**
 * The document with the applied plan: rewritten contents, reordered/surfaced skills, and reordered bullets spliced in;
 * nothing else changes. Chat may remove bullets (the group's last slots go, with the whitespace before them) and add
 * them (written like the group's last plain bullet, after its last slot, with the same separator).
 */
export function applyLatex(tex: string, parsed: LatexOutline, applied: { summary: string; skills?: string[]; groups: Outline['groups'] }): string {
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const original = new Map(parsed.outline.groups.flatMap((g) => g.units.map((u) => [u.id, u.text] as const)));
  for (const g of applied.groups) {
    const base = parsed.outline.groups.find((x) => x.id === g.id);
    const slots = base?.units.map((u) => parsed.spans.get(u.id)!) ?? [];
    if (!slots.length) continue;
    const plain = base!.units.filter((u) => !u.fixed).at(-1);
    const model = plain && parsed.spans.get(plain.id);
    const render = (u: Outline['groups'][number]['units'][number]) => {
      const from = parsed.spans.get(u.id) ?? model!;
      const content = u.text === original.get(u.id) ? tex.slice(from.cStart, from.cEnd) : rewriteContent(tex.slice(from.cStart, from.cEnd), u.text);
      return spliceSafe(tex.slice(from.start, from.cStart), content) + tex.slice(from.cEnd, from.end);
    };
    const units = g.units.filter((u) => parsed.spans.has(u.id) || model);
    units.slice(0, slots.length).forEach((u, i) => {
      const text = render(u);
      if (text !== tex.slice(slots[i].start, slots[i].end)) edits.push({ start: slots[i].start, end: slots[i].end, text });
    });
    for (let i = Math.max(units.length, 1); i < slots.length; i++) edits.push({ start: slots[i - 1].end, end: slots[i].end, text: '' });
    if (units.length > slots.length) {
      const last = slots[slots.length - 1];
      const lineStart = tex.lastIndexOf('\n', slots[0].start - 1) + 1;
      const indent = /^[ \t]*$/.test(tex.slice(lineStart, slots[0].start)) ? tex.slice(lineStart, slots[0].start) : '';
      const sep = slots.length > 1 ? tex.slice(slots[slots.length - 2].end, slots[slots.length - 1].start) : `\n${indent}`;
      edits.push({ start: last.end, end: last.end, text: units.slice(slots.length).map((u) => sep + render(u)).join('') });
    }
  }
  const s = parsed.summary;
  if (s && applied.summary !== parsed.outline.summary) edits.push({ start: s.start, end: s.end, text: rewriteContent(tex.slice(s.start, s.end), applied.summary) });
  const sk = parsed.skillsSpan;
  if (sk && applied.skills && applied.skills.length && applied.skills.join('|') !== parsed.outline.skills.join('|')) {
    const rendered = renderSkillsSpan(sk, applied.skills);
    if (rendered) edits.push({ start: sk.start, end: sk.end, text: rendered });
  }
  return edits.sort((a, b) => b.start - a.start).reduce((out, e) => spliceSafe(out.slice(0, e.start), e.text) + out.slice(e.end), tex);
}

// ---------------------------------------------------------------- compile

const TIMEOUT_MS = 20_000;
const MAX_PDF = 5 * 1024 * 1024;

/** The first TeX error of a log, short: what the user sees when their document does not compile. */
export function firstTexError(log: string): string {
  const lines = log.split('\n');
  const i = lines.findIndex((l) => l.startsWith('!'));
  if (i < 0) return 'The LaTeX did not compile.';
  const where = lines.slice(i + 1, i + 8).find((l) => /^l\.\d+/.test(l));
  // The source text TeX stopped at (l.72 \\faPhone ...) names the missing command, which "Undefined control sequence" alone does not.
  const m = where?.match(/^l\.(\d+)\s*(.*)/);
  return `${lines[i].slice(2).trim()}${m ? ` (line ${m[1]}${m[2] ? `: ${m[2].trim().slice(0, 60)}` : ''})` : ''}`.slice(0, 300);
}

/** pdflatex on one document in an empty temp dir: no shell escape, paranoid file access, clean environment. */
export async function runPdflatex(tex: string): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'tex-'));
  try {
    await writeFile(join(dir, 'resume.tex'), tex);
    await new Promise<void>((resolve, reject) =>
      execFile(
        process.env.LATEX_BIN || 'pdflatex',
        ['-no-shell-escape', '-interaction=nonstopmode', '-halt-on-error', 'resume.tex'],
        {
          cwd: dir, timeout: TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
          env: { PATH: process.env.PATH ?? '', HOME: dir, TEXMFVAR: dir, openin_any: 'p', openout_any: 'p', shell_escape: 'f' },
        },
        async (err) => {
          if (!err) return resolve();
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return reject(new RenderUnavailable('pdflatex is not installed'));
          if (err.killed) return reject(new LatexError('The LaTeX took too long to compile.'));
          reject(new LatexError(firstTexError(await readFile(join(dir, 'resume.log'), 'utf8').catch(() => ''))));
        }
      )
    );
    if ((await stat(join(dir, 'resume.pdf'))).size > MAX_PDF) throw new LatexError('The PDF is over 5 MB.');
    return await readFile(join(dir, 'resume.pdf'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Compiles a checked document: on the LaTeX worker (LATEX_URL), or in-process only when LATEX_LOCAL=1. */
export async function compileLatex(tex: string): Promise<Buffer> {
  const url = process.env.LATEX_URL;
  if (!url) {
    if (process.env.LATEX_LOCAL === '1') return runPdflatex(tex);
    throw new RenderUnavailable('LaTeX is not set up on this server');
  }
  const res = await fetch(`${url.replace(/\/$/, '')}/compile`, {
    method: 'POST', body: tex, headers: { 'content-type': 'text/plain; charset=utf-8' }, signal: AbortSignal.timeout(TIMEOUT_MS + 20_000),
  });
  if (res.ok) return Buffer.from(await res.arrayBuffer());
  const body = await res.json().catch(() => ({})) as { error?: string };
  if (res.status === 422 || res.status === 400) throw new LatexError(String(body.error ?? 'The LaTeX did not compile.').slice(0, 300));
  if (res.status === 503) throw new RenderUnavailable('The LaTeX worker is busy');
  throw new Error(`latex worker ${res.status}`);
}
