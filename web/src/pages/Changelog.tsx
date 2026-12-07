import { Link } from 'react-router-dom';
import { Page, PageHeader } from '../components/ui/page';
import { FRONT_DOOR } from '../components/SiteFooter';
import { CHANGELOG_RELEASES, type ChangelogCategory } from '../data/changelog';
import { formatBuildLabel } from '../lib/buildInfo';
import { HOSTED } from '../lib/mode';

const linkClass = 'text-foreground underline decoration-border-strong underline-offset-4 hover:decoration-foreground';

const BADGE_TONE: Record<ChangelogCategory, string> = {
  Added: 'bg-tint-green text-foreground',
  Improved: 'bg-tint-blue text-foreground',
  Fixed: 'bg-tint-yellow text-foreground',
  Security: 'bg-tint-pink text-foreground',
  'Self-hosting': 'bg-tint-lavender text-foreground',
  Product: 'bg-secondary text-foreground',
};

/** Public /changelog page showing recent user-facing updates and the live build tag. */
export function Changelog() {
  const buildLabel = formatBuildLabel();

  return (
    <Page>
      <PageHeader
        title="Changelog"
        description="Recent improvements, new features, and fixes in CareerAgent."
        actions={
          <span
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 font-mono text-xs text-muted-foreground"
            title="Active webapp build version and commit"
          >
            <span>Build</span>
            <span className="font-medium text-foreground">{buildLabel}</span>
          </span>
        }
      />

      <div className="space-y-8">
        {CHANGELOG_RELEASES.map((release) => (
          <section
            key={release.version}
            aria-label={release.version}
            className="rounded-md border border-border bg-card p-5 sm:p-6"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border pb-3">
              <h2 className="text-lg font-semibold text-foreground">{release.version}</h2>
              <span className="font-mono text-xs text-muted-foreground">{release.date}</span>
            </div>
            <p className="mt-3 text-sm leading-relaxed text-muted-foreground">{release.summary}</p>

            <div className="mt-5 space-y-4">
              {release.groups.map((group) => (
                <div key={group.category}>
                  <span
                    className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${BADGE_TONE[group.category]}`}
                  >
                    {group.category}
                  </span>
                  <ul className="mt-2 list-disc space-y-1.5 pl-5 text-sm leading-relaxed text-muted-foreground">
                    {group.items.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>

      <p className="mt-8 border-t border-border pt-6 text-sm text-muted-foreground">
        Full commit history and tagged source archives are on{' '}
        <a href={`${FRONT_DOOR}/releases`} target="_blank" rel="noopener noreferrer" className={linkClass}>
          GitHub releases
        </a>
        {HOSTED && (
          <>
            {' '}
            · Check live service health on{' '}
            <Link to="/status" className={linkClass}>
              Status
            </Link>
          </>
        )}
        .
      </p>
    </Page>
  );
}
