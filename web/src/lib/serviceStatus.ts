export const API_UNAVAILABLE_MESSAGE =
  'Unable to reach the CareerAgent API right now. Please try again in a moment.';

export const API_TEMPORARILY_UNAVAILABLE_MESSAGE =
  'The CareerAgent API is temporarily unavailable. Please try again in a moment.';

/**
 * Returns true when an error indicates the backend/API could not be reached or
 * returned a transient server failure (5xx / network drop / timeout), and false
 * for 4xx client errors or user-cancelled requests (AbortError).
 */
export function isBackendUnavailableError(error: unknown): boolean {
  if (!error) return false;

  if (typeof error === 'object' && error !== null && 'name' in error) {
    const name = (error as { name: unknown }).name;
    if (name === 'AbortError') return false;
  }

  if (typeof error === 'object' && error !== null && 'status' in error) {
    const status = (error as { status: unknown }).status;
    if (typeof status === 'number') {
      if (status >= 400 && status < 500) return false;
      if (status === 0 || status >= 500) return true;
    }
  }

  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code: unknown }).code;
    if (
      code === 'network_error' ||
      code === 'busy' ||
      code === 'search_unavailable' ||
      code === 'service_unavailable'
    ) {
      return true;
    }
  }

  if (error instanceof TypeError) return true;

  if (typeof error === 'object' && error !== null && 'name' in error) {
    const name = (error as { name: unknown }).name;
    if (name === 'NetworkError') return true;
  }

  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    if (
      msg.includes('failed to fetch') ||
      msg.includes('load failed') ||
      msg.includes('networkerror') ||
      msg.includes('network request failed') ||
      msg.includes('network error') ||
      msg.includes('connection refused') ||
      msg.includes('timed out') ||
      msg.includes('timeout')
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Maps raw browser network errors ("Failed to fetch", "Load failed") or 5xx errors
 * to a calm, production-grade message while preserving 4xx server explanations.
 */
export function friendlyApiErrorMessage(
  error: unknown,
  fallback = 'Something went wrong. Please try again.'
): string {
  if (isBackendUnavailableError(error)) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'serverMessage' in error &&
      typeof (error as { serverMessage?: unknown }).serverMessage === 'string' &&
      (error as { serverMessage: string }).serverMessage.trim()
    ) {
      return (error as { serverMessage: string }).serverMessage;
    }
    return API_UNAVAILABLE_MESSAGE;
  }
  if (error instanceof Error && error.message.trim()) return error.message;
  return fallback;
}
