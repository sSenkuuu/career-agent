import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Sparkles } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { BETA_FREE } from '../lib/beta';
import { BATCH, evaluateCreditCost, startForYouRun, useEvaluationRun } from '../lib/evaluationRun';
import type { ForYouFilters } from '../lib/matchEstimate';
import { useCreditWeights } from '../lib/saas/hooks';
import { credits, creditsLeft } from '../lib/saas/limits';
import { cn } from '../lib/utils';

const QUICK_PICKS = [20, 50, 100, 500, 1000] as const;

/** Header control for batch AI evaluation of any positive number of top unscored For you candidates. */
export function EvaluateTopControl({ filters, onBatch, className }: { filters: ForYouFilters; onBatch?: () => void; className?: string }) {
  const { session } = useAuth();
  const weights = useCreditWeights();
  const run = useEvaluationRun();
  const [open, setOpen] = useState(false);
  const [rawCount, setRawCount] = useState('20');
  const root = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    const t = setTimeout(() => inputRef.current?.select(), 0);
    return () => { clearTimeout(t); document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc); };
  }, [open]);

  const busy = run.phase === 'collecting' || run.phase === 'evaluating';
  const hideCredits = BETA_FREE || Boolean(session?.unlimited);

  const parsed = Number.parseInt(rawCount, 10);
  const count = Number.isFinite(parsed) && parsed >= 1 ? parsed : 0;
  const valid = count >= 1;
  const cost = valid ? evaluateCreditCost(count, weights) : 0;
  const batches = valid ? Math.ceil(count / BATCH) : 0;
  const left = session?.usage ? creditsLeft(session.usage) : null;
  const shortCredits = !hideCredits && valid && left !== null && cost > left;

  const submit = () => {
    if (!valid || busy) return;
    setOpen(false);
    void startForYouRun(filters, count, [], onBatch);
  };

  return (
    <div ref={root} className={cn('relative', className)}>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={busy}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-xs border border-border-strong bg-card px-2 text-xs font-medium text-foreground hover:bg-muted cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
      >
        <Sparkles className="size-3 text-primary-text shrink-0" aria-hidden="true" />
        <span className="sm:hidden">{busy ? 'Scoring…' : 'Evaluate'}</span>
        <span className="hidden sm:inline">{busy ? 'Evaluating…' : 'Evaluate top'}</span>
        <ChevronDown className="size-3 text-muted-foreground shrink-0" aria-hidden="true" />
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="Evaluate top jobs"
          className="absolute right-0 top-full z-30 mt-1.5 w-64 max-w-[calc(100vw-2rem)] rounded-md border border-border bg-popover p-3 text-xs shadow-lg lg:left-0 lg:right-auto"
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
            className="space-y-2.5"
          >
            <label className="block space-y-1">
              <span className="font-medium text-foreground">Number of top unscored jobs</span>
              <input
                ref={inputRef}
                type="number"
                min={1}
                step={1}
                inputMode="numeric"
                value={rawCount}
                onChange={(e) => setRawCount(e.target.value)}
                placeholder="e.g. 100"
                className="mt-1 h-8 w-full rounded-xs border border-border-strong bg-background px-2.5 text-sm text-foreground outline-none focus:border-foreground"
              />
            </label>

            <div className="flex flex-wrap gap-1">
              {QUICK_PICKS.map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => setRawCount(String(n))}
                  className={cn(
                    'rounded-xs border px-1.5 py-0.5 text-[11px] font-medium transition-colors cursor-pointer',
                    count === n
                      ? 'border-foreground bg-foreground text-background'
                      : 'border-border bg-card text-muted-foreground hover:border-border-strong hover:text-foreground'
                  )}
                >
                  {n}
                </button>
              ))}
            </div>

            {valid ? (
              <div className="space-y-0.5 text-[11px] text-muted-foreground">
                <p>
                  Up to <span className="font-medium text-foreground">{count.toLocaleString('en-IN')}</span>{' '}
                  {count === 1 ? 'job' : 'jobs'} ({batches} {batches === 1 ? 'batch' : 'batches'})
                  {!hideCredits && (
                    <>
                      {' · '}
                      <span className="font-medium text-foreground">{credits(cost)}</span>{' '}
                      {cost === 1 ? 'credit' : 'credits'}
                    </>
                  )}
                </p>
                {shortCredits && typeof left === 'number' && (
                  <p className="text-amber-600 dark:text-amber-400">
                    Needs {credits(cost)} credits; you have {credits(left)} left (stops automatically when credits run out).
                  </p>
                )}
              </div>
            ) : (
              <p className="text-[11px] text-destructive">Enter a positive number of jobs (1 or more).</p>
            )}

            <div className="flex justify-end gap-1.5 pt-0.5">
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="h-7 rounded-xs px-2.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!valid || busy}
                className="h-7 rounded-xs bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
              >
                {valid ? `Evaluate ${count.toLocaleString('en-IN')}` : 'Evaluate'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
