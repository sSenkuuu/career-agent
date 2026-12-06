import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Sparkles } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { BETA_FREE } from '../lib/beta';
import { startForYouRun, useEvaluationRun } from '../lib/evaluationRun';
import type { ForYouFilters } from '../lib/matchEstimate';
import { useCreditWeights } from '../lib/saas/hooks';
import { credits } from '../lib/saas/limits';
import { cn } from '../lib/utils';

const TOP_OPTIONS = [20, 40, 60, 100] as const;

/** Compact menu for batch AI evaluation of the top N unscored For you candidates (in multiples of 20). */
export function EvaluateTopControl({ filters, onBatch, className }: { filters: ForYouFilters; onBatch?: () => void; className?: string }) {
  const { session } = useAuth();
  const weights = useCreditWeights();
  const run = useEvaluationRun();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc); };
  }, [open]);

  const busy = run.phase === 'collecting' || run.phase === 'evaluating';
  const hideCredits = BETA_FREE || Boolean(session?.unlimited);

  return (
    <div ref={root} className={cn('relative', className)}>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={busy}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-xs border border-border-strong bg-card px-2 text-xs font-medium text-foreground hover:bg-muted cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
      >
        <Sparkles className="size-3 text-primary-text" aria-hidden="true" />
        <span>{busy ? 'Evaluating…' : 'Evaluate top'}</span>
        <ChevronDown className="size-3 text-muted-foreground" aria-hidden="true" />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-full z-30 mt-1 w-48 rounded-md border border-border bg-popover p-1 text-xs shadow-lg">
          {TOP_OPTIONS.map((n) => {
            const cost = (n / 20) * weights.evaluate_bulk;
            return (
              <button
                key={n}
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  void startForYouRun(filters, n, [], onBatch);
                }}
                className="flex w-full items-center justify-between rounded-sm px-2.5 py-2 text-left text-foreground hover:bg-muted cursor-pointer"
              >
                <span>Top {n}</span>
                {!hideCredits && <span className="text-muted-foreground">{credits(cost)} credits</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
