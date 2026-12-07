import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { Page } from '../ui/page';
import { ServiceUnavailable } from '../ServiceUnavailable';

/** Renders children for signed-in users; sends everyone else to /signin with a way back. */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { session, loading, apiUnavailable, refresh } = useAuth();
  const { pathname, search } = useLocation();
  if (loading) return <p className="sr-only" role="status">Checking your session…</p>;
  if (!session && apiUnavailable) {
    return (
      <Page>
        <div className="py-8 sm:py-12">
          <ServiceUnavailable
            context="your account"
            onRetry={() => void refresh()}
            retrying={loading}
          />
        </div>
      </Page>
    );
  }
  if (!session) return <Navigate to={`/signin?next=${encodeURIComponent(pathname + search)}`} replace />;
  return <>{children}</>;
}
