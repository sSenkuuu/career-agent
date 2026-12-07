import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  API_UNAVAILABLE_MESSAGE,
  friendlyApiErrorMessage,
  isBackendUnavailableError,
} from '../src/lib/serviceStatus.ts';

test('isBackendUnavailableError identifies network, timeout, and 5xx outages', () => {
  assert.equal(isBackendUnavailableError({ status: 0 }), true);
  assert.equal(isBackendUnavailableError({ status: 500 }), true);
  assert.equal(isBackendUnavailableError({ status: 502 }), true);
  assert.equal(isBackendUnavailableError({ status: 503 }), true);
  assert.equal(isBackendUnavailableError({ status: 504 }), true);

  assert.equal(isBackendUnavailableError({ code: 'network_error' }), true);
  assert.equal(isBackendUnavailableError({ code: 'busy' }), true);
  assert.equal(isBackendUnavailableError({ code: 'search_unavailable' }), true);
  assert.equal(isBackendUnavailableError({ code: 'service_unavailable' }), true);

  assert.equal(isBackendUnavailableError(new TypeError('Failed to fetch')), true);
  assert.equal(isBackendUnavailableError(new Error('Failed to fetch')), true);
  assert.equal(isBackendUnavailableError(new Error('Load failed')), true);
  assert.equal(isBackendUnavailableError(new Error('NetworkError when attempting to fetch resource.')), true);
  assert.equal(isBackendUnavailableError(new Error('Request timed out')), true);
});

test('isBackendUnavailableError excludes 4xx client responses and AbortError', () => {
  for (const status of [400, 401, 403, 404, 422, 429]) {
    assert.equal(isBackendUnavailableError({ status }), false);
    assert.equal(isBackendUnavailableError(Object.assign(new Error('Bad input'), { status })), false);
  }
  const abort = new Error('The operation was aborted.');
  abort.name = 'AbortError';
  assert.equal(isBackendUnavailableError(abort), false);
  assert.equal(isBackendUnavailableError(null), false);
  assert.equal(isBackendUnavailableError(undefined), false);
});

test('friendlyApiErrorMessage hides raw browser fetch errors while preserving 4xx explanations', () => {
  assert.equal(friendlyApiErrorMessage(new TypeError('Failed to fetch')), API_UNAVAILABLE_MESSAGE);
  assert.equal(
    friendlyApiErrorMessage(Object.assign(new Error('Server busy'), { status: 503, serverMessage: 'Restarting search index.' })),
    'Restarting search index.'
  );
  assert.equal(
    friendlyApiErrorMessage(Object.assign(new Error('Invalid email address'), { status: 400 })),
    'Invalid email address'
  );
  assert.equal(friendlyApiErrorMessage({}, 'Custom fallback'), 'Custom fallback');
});
