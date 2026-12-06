import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { API_BASE_URL } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { saas, type AppNotification } from '../lib/saas/client';
import { useNotifications, useUnreadNotifications } from '../lib/saas/hooks';
import { latestUnreadBroadcast, linkTarget, markedRead, unreadIn } from '../lib/notifications';

interface Banner { id: string; text: string; severity: 'info' | 'warning'; link: { href: string; label: string } | null }
const KEY = 'careeragent-banner-dismissed';
const BROADCAST_KEY = 'careeragent-broadcast-dismissed';
const read = () => { try { return localStorage.getItem(KEY); } catch { return null; } };
const readDismissedBroadcasts = (): string[] => {
  try {
    const raw = JSON.parse(localStorage.getItem(BROADCAST_KEY) || '[]');
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
};
const rememberBroadcastDismissed = (id: string) => {
  try {
    const next = [...new Set([...readDismissedBroadcasts(), id])].slice(-20);
    localStorage.setItem(BROADCAST_KEY, JSON.stringify(next));
  } catch { /* private mode: it stays dismissed via SWR until reload */ }
};
const isPath = (h: string) => /^\/(?![/\\])\S*$/.test(h);
const isHttps = (h: string) => { try { return new URL(h).protocol === 'https:'; } catch { return false; } };

function CloseIcon() {
  return <svg viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden><path d="M4 4l8 8M12 4l-8 8" /></svg>;
}

/**
 * The owner's site-wide notice (GET /v1/announcement, set in the admin) plus any unread admin broadcast notification
 * for signed-in users. Dismissal is remembered per id and synced to the notifications bell caches.
 */
export function AnnouncementBanner() {
  const { session } = useAuth();
  const notifList = useNotifications(Boolean(session));
  const unreadCount = useUnreadNotifications();
  const [dismissedIds, setDismissedIds] = useState<string[]>(readDismissedBroadcasts);
  const [banner, setBanner] = useState<Banner | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    const go = () => fetch(`${API_BASE_URL}/v1/announcement`, { signal: ctl.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((b: Banner | null) => { if (b && typeof b.id === 'string' && typeof b.text === 'string' && b.id !== read()) setBanner(b); })
      .catch(() => {});
    const idle = (window as { requestIdleCallback?: (f: () => void) => number }).requestIdleCallback;
    const t = idle ? idle(go) : window.setTimeout(go, 300);
    return () => { ctl.abort(); if (!idle) window.clearTimeout(t); };
  }, []);

  const broadcast = session && notifList.data?.notifications
    ? latestUnreadBroadcast(notifList.data.notifications, dismissedIds)
    : null;

  const markBroadcast = (n: AppNotification, clicked: boolean) => {
    rememberBroadcastDismissed(n.id);
    setDismissedIds((ids) => (ids.includes(n.id) ? ids : [...ids, n.id]));
    const current = notifList.data?.notifications;
    if (current) {
      const next = markedRead(current, n.id, clicked);
      const unread = unreadIn(next);
      void notifList.mutate({ notifications: next, unread }, { revalidate: false });
      void unreadCount.mutate({ unread }, { revalidate: false });
    }
    saas().markNotification(n.id, clicked ? 'clicked' : 'viewed').catch(() => {
      void notifList.mutate();
      void unreadCount.mutate();
    });
  };

  if (!banner && !broadcast) return null;

  const broadcastTarget = broadcast ? linkTarget(broadcast.link) : null;
  const broadcastBody = broadcast?.body
    ? (broadcast.body.length > 180 ? `${broadcast.body.slice(0, 177).trimEnd()}…` : broadcast.body)
    : '';
  const broadcastLink = broadcast && broadcastTarget && (broadcastTarget.kind === 'path' ? (
    <Link to={broadcastTarget.href} onClick={() => markBroadcast(broadcast, true)} className="font-medium underline underline-offset-4">Learn more</Link>
  ) : (
    <a href={broadcastTarget.href} target="_blank" rel="noreferrer noopener" onClick={() => markBroadcast(broadcast, true)} className="font-medium underline underline-offset-4">Learn more</a>
  ));

  const warn = banner?.severity === 'warning';
  const bannerLink = banner?.link && (isPath(banner.link.href) ? (
    <Link to={banner.link.href} className="font-medium underline underline-offset-4">{banner.link.label}</Link>
  ) : isHttps(banner.link.href) ? (
    <a href={banner.link.href} target="_blank" rel="noreferrer noopener" className="font-medium underline underline-offset-4">{banner.link.label}</a>
  ) : null);

  return (
    <>
      {broadcast && (
        <div role="status" className="relative z-30 flex shrink-0 items-center gap-2 border-b border-border bg-tint-blue/50 px-4 py-1.5 text-sm text-foreground sm:px-8">
          <span aria-hidden className="size-2 shrink-0 rounded-full bg-primary" />
          <p className="min-w-0 flex-1 break-words">
            <span className="font-medium">{broadcast.title}</span>
            {broadcastBody && <span className="text-muted-foreground"> — {broadcastBody}</span>}{' '}
            {broadcastLink}
          </p>
          <button
            type="button"
            aria-label={`Dismiss "${broadcast.title}"`}
            onClick={() => markBroadcast(broadcast, false)}
            className="-mr-2 inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-xs text-muted-foreground hover:bg-background hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
          >
            <CloseIcon />
          </button>
        </div>
      )}
      {banner && (
        <div role="status" className="relative z-30 flex shrink-0 items-center gap-2 border-b border-border bg-muted px-4 py-1.5 text-sm text-foreground sm:px-8">
          {/* Severity marker, no hue: a ring for info, a solid square for a warning. */}
          <span aria-hidden className={warn ? 'size-2 shrink-0 bg-foreground' : 'size-2 shrink-0 rounded-full border border-foreground'} />
          <p className="min-w-0 flex-1 break-words">
            <span className="sr-only">{warn ? 'Warning: ' : 'Notice: '}</span>
            {banner.text} {bannerLink}
          </p>
          <button
            type="button" aria-label="Dismiss announcement"
            onClick={() => { try { localStorage.setItem(KEY, banner.id); } catch { /* private mode: it shows again next visit */ } setBanner(null); }}
            className="-mr-2 inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-xs text-muted-foreground hover:bg-background hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
          >
            <CloseIcon />
          </button>
        </div>
      )}
    </>
  );
}
