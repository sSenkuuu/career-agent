import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { RefreshCw, ServerOff } from 'lucide-react';
import { Button } from './ui/button';
import { HOSTED, SELFHOST } from '../lib/mode';
import { cn } from '../lib/utils';

interface ServiceUnavailableProps {
  /** Short noun phrase describing what could not load, e.g. "market data". */
  context?: string;
  title?: string;
  body?: string;
  onRetry?: () => void;
  retrying?: boolean;
  retryLabel?: string;
  /** Render a tighter card suitable for split panes or inline panels. */
  compact?: boolean;
  hideStatusLink?: boolean;
  hideHomeLink?: boolean;
  extraAction?: ReactNode;
  className?: string;
}

/**
 * Production-grade fallback shown on data-backed routes when the CareerAgent API
 * is temporarily unreachable or restarting.
 */
export function ServiceUnavailable({
  context,
  title,
  body,
  onRetry,
  retrying = false,
  retryLabel,
  compact = false,
  hideStatusLink = false,
  hideHomeLink = false,
  extraAction,
  className,
}: ServiceUnavailableProps) {
  const defaultTitle = SELFHOST
    ? 'CareerAgent backend is unavailable'
    : 'CareerAgent API is temporarily unavailable';
  const defaultBody = SELFHOST
    ? `Unable to connect to the local backend${context ? ` to load ${context}` : ''}. Make sure the CareerAgent API container is running and try again.`
    : `We couldn't reach our servers${context ? ` to load ${context}` : ''} right now. This is usually a brief maintenance window or server restart — your saved data is safe.`;

  return (
    <div
      role="alert"
      className={cn(
        'mx-auto flex w-full max-w-lg flex-col items-center rounded-xl border border-border bg-card text-center shadow-xs',
        compact ? 'px-5 py-7' : 'px-6 py-10 sm:px-8 sm:py-12',
        className
      )}
    >
      <span className="mb-3 inline-flex items-center gap-2 rounded-full border border-border bg-muted/60 px-3 py-1 text-xs font-medium text-muted-foreground">
        <span aria-hidden="true" className="size-2 rounded-full bg-amber-500" />
        <ServerOff aria-hidden="true" className="size-3.5" />
        Service interruption
      </span>
      <h2 className={cn('font-semibold tracking-tight text-foreground', compact ? 'text-lg' : 'text-xl sm:text-2xl')}>
        {title ?? defaultTitle}
      </h2>
      <p className="mt-2 max-w-[44ch] text-sm leading-relaxed text-muted-foreground">
        {body ?? defaultBody}
      </p>
      {(onRetry || extraAction || (HOSTED && !hideStatusLink) || !hideHomeLink) && (
        <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
          {onRetry && (
            <Button variant="primary" size={compact ? 'sm' : 'md'} onClick={onRetry} disabled={retrying}>
              <RefreshCw className={retrying ? 'animate-spin' : ''} aria-hidden="true" />
              {retrying ? 'Checking…' : (retryLabel ?? 'Try again')}
            </Button>
          )}
          {extraAction}
          {HOSTED && !hideStatusLink && (
            <Button asChild variant="secondary" size={compact ? 'sm' : 'md'}>
              <Link to="/status">System status</Link>
            </Button>
          )}
          {!hideHomeLink && (
            <Button asChild variant="ghost" size={compact ? 'sm' : 'md'}>
              <Link to="/">Back to home</Link>
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
