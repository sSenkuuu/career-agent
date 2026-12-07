import type { ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { LogIn } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { hasBrowserCopy, refreshAccount, useAccountStatus } from '../../lib/profileStorage';
import { Button } from '../ui/button';
import { Page } from '../ui/page';
import { PageSkeleton } from '../ui/skeleton';
import { EmptyState } from '../ui/empty-state';
import { ServiceUnavailable } from '../ServiceUnavailable';

/**
 * Personal pages (profile, pipeline, drafts, For you) need an account: that is where their data lives. Signed out it
 * asks to sign in; signed in it waits for the account's data, and offers a retry when that did not load.
 */
export function RequireAccount({ what, children }: { what: string; children: ReactNode }) {
  const { session, loading, apiUnavailable, refresh } = useAuth();
  const status = useAccountStatus();
  if (loading || (session && status === 'loading')) return <PageSkeleton label="Loading your account" />;
  if (!session && apiUnavailable) {
    return (
      <Page>
        <div className="py-8 sm:py-12">
          <ServiceUnavailable
            context={`your ${what}`}
            onRetry={() => void refresh()}
            retrying={loading}
          />
        </div>
      </Page>
    );
  }
  if (!session) return <SignInPrompt what={what} />;
  if (status === 'error') {
    return (
      <Page>
        <div className="py-8 sm:py-12">
          <ServiceUnavailable
            context={`your ${what}`}
            title="Unable to load your account"
            body="We couldn't reach our servers to load your account data right now. None of your saved items were changed — please try again in a moment."
            onRetry={() => void refreshAccount()}
          />
        </div>
      </Page>
    );
  }
  return <>{children}</>;
}

export function SignInPrompt({ what }: { what: string }) {
  const { pathname, search } = useLocation();
  return (
    <EmptyState
      icon={<LogIn />}
      title={`Sign in to see your ${what}`}
      body={
        hasBrowserCopy()
          ? 'Your profile, pipeline, scores and drafts are kept in your account, so every device shows the same. What this browser saved before moves into your account when you sign in.'
          : 'Your profile, pipeline, scores and drafts are kept in your account, so every device shows the same. Browsing and searching jobs needs no account.'
      }
      action={
        <>
          <Button asChild variant="primary">
            <Link to={`/signin?next=${encodeURIComponent(pathname + search)}`}>Sign in</Link>
          </Button>
          <Button asChild variant="secondary">
            <Link to="/jobs">Browse jobs</Link>
          </Button>
        </>
      }
    />
  );
}

/** For a personal action (pin, mark applied, save): runs it signed in, otherwise goes to sign-in and back here. */
export function useSignedInAction() {
  const { session } = useAuth();
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  return (run: () => void) => (session ? run() : navigate(`/signin?next=${encodeURIComponent(pathname + search)}`));
}
