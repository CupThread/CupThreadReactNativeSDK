import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { isSafeLinkUrl, openSafeLinkUrl, sanitizeSafeLinkUrl } from '../src/utils/linkUrl';
import { formatDate } from '../src/utils/formatters';
import {
  useToggleVote,
  withOptimisticVote,
  withServerVote,
  withVoteRollback,
} from '../src/hooks/useToggleVote';
import { FeedbackClient } from '../src/client/FeedbackClient';
import {
  AuthenticationRequiredException,
  InvalidResponseException,
  UnexpectedStatusException,
  UnreadableUploadResponseException,
  UploadRejectedException,
  UploadValidationException,
} from '../src/client/FeedbackException';
import { UserTokenStore } from '../src/client/UserTokenStore';
import type { FeatureRequestItem } from '../src/types';

// ---------------------------------------------------------------------------
// Issue #10 — isSafeLinkUrl scheme allowlist
// ---------------------------------------------------------------------------

test('isSafeLinkUrl allows http and https URLs', () => {
  assert.equal(isSafeLinkUrl('https://cupthread.com/changelog'), true);
  assert.equal(isSafeLinkUrl('http://cupthread.com'), true);
});

test('isSafeLinkUrl normalizes whitespace and case before matching the scheme', () => {
  assert.equal(isSafeLinkUrl('  HTTPS://cupthread.com'), true);
  assert.equal(isSafeLinkUrl('https://cupthread.com '), true);
  assert.equal(isSafeLinkUrl('Http://Example.COM'), true);
  assert.equal(isSafeLinkUrl('java\nscript:alert(1)'), false);
  assert.equal(isSafeLinkUrl('\u0000javascript:alert(1)'), false);
  assert.equal(isSafeLinkUrl(' tel:+18005550199'), false);
});

test('isSafeLinkUrl rejects dangerous and custom schemes', () => {
  assert.equal(isSafeLinkUrl('javascript:alert(1)'), false);
  assert.equal(isSafeLinkUrl('tel:+18005550199'), false);
  assert.equal(isSafeLinkUrl('sms:+18005550199'), false);
  assert.equal(isSafeLinkUrl('facetime:+18005550199'), false);
  assert.equal(isSafeLinkUrl('intent://share#Intent;end'), false);
  assert.equal(isSafeLinkUrl('myapp://deep/link'), false);
  assert.equal(isSafeLinkUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeLinkUrl('file:///etc/passwd'), false);
});

test('isSafeLinkUrl rejects scheme-relative, relative, and empty inputs', () => {
  assert.equal(isSafeLinkUrl('//evil.example.com'), false);
  assert.equal(isSafeLinkUrl('not-a-url'), false);
  assert.equal(isSafeLinkUrl(''), false);
  assert.equal(isSafeLinkUrl('   '), false);
  assert.equal(isSafeLinkUrl(undefined as any), false);
});

test('isSafeLinkUrl handles mailto behind an explicit opt-in', () => {
  assert.equal(isSafeLinkUrl('mailto:hi@cupthread.com'), false);
  assert.equal(isSafeLinkUrl('mailto:hi@cupthread.com', { allowMailto: true }), true);
  assert.equal(isSafeLinkUrl('MAILTO:hi@cupthread.com', { allowMailto: true }), true);
});

test('sanitizeSafeLinkUrl returns trimmed safe URL or null for unsafe URLs', () => {
  assert.equal(sanitizeSafeLinkUrl('  https://cupthread.com  '), 'https://cupthread.com');
  assert.equal(sanitizeSafeLinkUrl('http://example.com/foo'), 'http://example.com/foo');
  assert.equal(sanitizeSafeLinkUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeSafeLinkUrl('  tel:+12345 '), null);
  assert.equal(sanitizeSafeLinkUrl(''), null);
});

// ---------------------------------------------------------------------------
// Issue #11 — formatDate future-timestamp clamp
// ---------------------------------------------------------------------------

test('formatDate clamps small future clock skew to "Just now"', () => {
  const in30Seconds = new Date(Date.now() + 30 * 1000).toISOString();
  assert.equal(formatDate(in30Seconds), 'Just now');

  const in2Hours = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  assert.equal(formatDate(in2Hours), 'Just now');
});

test('formatDate renders far-future timestamps as a calendar date, not "Just now"', () => {
  const inOneYear = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
  const rendered = formatDate(inOneYear.toISOString());

  assert.notEqual(rendered, 'Just now');
  assert.ok(rendered.includes(String(inOneYear.getFullYear())), `Expected year in "${rendered}"`);
});

test('formatDate still renders past timestamps relatively', () => {
  const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  assert.equal(formatDate(fiveMinAgo), '5m ago');

  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  assert.equal(formatDate(twoHoursAgo), '2h ago');
});

// ---------------------------------------------------------------------------
// Issue #4 — shared vote transforms (optimistic / server / delta rollback)
// ---------------------------------------------------------------------------

function makeItem(overrides: Partial<FeatureRequestItem> = {}): FeatureRequestItem {
  return {
    id: 'fr_1',
    appId: 'app_1',
    title: 'Original title',
    description: 'desc',
    status: 'open',
    approved: true,
    voteCount: 10,
    hasVoted: false,
    isOwnRequest: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

test('withOptimisticVote flips hasVoted and adjusts count, clamped at zero', () => {
  const upvoted = withOptimisticVote(makeItem({ hasVoted: false, voteCount: 10 }));
  assert.equal(upvoted.hasVoted, true);
  assert.equal(upvoted.voteCount, 11);

  const unvoted = withOptimisticVote(makeItem({ hasVoted: true, voteCount: 10 }));
  assert.equal(unvoted.hasVoted, false);
  assert.equal(unvoted.voteCount, 9);

  const clamped = withOptimisticVote(makeItem({ hasVoted: true, voteCount: 0 }));
  assert.equal(clamped.voteCount, 0);
});

test('withVoteRollback reverts only the vote fields against current state, not a stale snapshot', () => {
  const item = makeItem({ hasVoted: false, voteCount: 10 });

  // Tap: optimistic upvote applied -> current state now shows the optimistic vote
  const preVoteSnapshot = { hasVoted: item.hasVoted, voteCount: item.voteCount };
  const optimistic = withOptimisticVote(item);
  assert.equal(optimistic.hasVoted, true);
  assert.equal(optimistic.voteCount, 11);

  // Meanwhile, some other field changed (e.g. moderator renamed the request)
  const currentState = { ...optimistic, title: 'Renamed by moderator' };

  const rolledBack = withVoteRollback(currentState, preVoteSnapshot);
  assert.equal(rolledBack.hasVoted, false);
  assert.equal(rolledBack.voteCount, 10);
  // The concurrent field change survives the rollback
  assert.equal(rolledBack.title, 'Renamed by moderator');
});

test('withVoteRollback restores the exact pre-tap count even when the optimistic was clamped', () => {
  const item = makeItem({ hasVoted: true, voteCount: 1 });
  const preVoteSnapshot = { hasVoted: item.hasVoted, voteCount: item.voteCount };

  // Optimistic un-vote, then concurrent change
  const currentState = { ...withOptimisticVote(item), title: 'Touched' };
  assert.equal(currentState.voteCount, 0);

  const rolledBack = withVoteRollback(currentState, preVoteSnapshot);
  assert.equal(rolledBack.hasVoted, true);
  assert.equal(rolledBack.voteCount, 1);
  assert.equal(rolledBack.title, 'Touched');

  // Degenerate hasVoted=true + voteCount=0: optimistic clamps at 0, rollback is exact
  const zeroItem = makeItem({ hasVoted: true, voteCount: 0 });
  const zeroRollback = withVoteRollback(withOptimisticVote(zeroItem), {
    hasVoted: zeroItem.hasVoted,
    voteCount: zeroItem.voteCount,
  });
  assert.equal(zeroRollback.hasVoted, true);
  assert.equal(zeroRollback.voteCount, 0);
});

test('withServerVote applies the server truth as-is', () => {
  const current = makeItem({ hasVoted: true, voteCount: 99, title: 'Whatever current is' });
  const updated = withServerVote(current, { voted: false, voteCount: 98 });
  assert.equal(updated.hasVoted, false);
  assert.equal(updated.voteCount, 98);
  assert.equal(updated.title, 'Whatever current is');
});

// ---------------------------------------------------------------------------
// Issue #4 — Hook-level double-tap and in-flight guard tests
// ---------------------------------------------------------------------------

function renderTestHook<T>(hookFn: () => T) {
  const states: any[] = [];
  const refs: any[] = [];
  const effects: Array<{ cleanup?: (() => void) | void; deps?: any[] }> = [];
  const pendingEffects: Array<() => void> = [];
  let index = 0;
  let effectIndex = 0;
  const listeners: (() => void)[] = [];

  const dispatcher = {
    useRef<V>(initial: V) {
      const idx = index++;
      if (!refs[idx]) refs[idx] = { current: initial };
      return refs[idx];
    },
    useState<V>(initial: V | (() => V)) {
      const idx = index++;
      if (!(idx in states)) {
        states[idx] = typeof initial === 'function' ? (initial as () => V)() : initial;
      }
      const setter = (val: V | ((prev: V) => V)) => {
        const nextVal = typeof val === 'function' ? (val as (prev: V) => V)(states[idx]) : val;
        if (Object.is(nextVal, states[idx])) return;
        states[idx] = nextVal;
        listeners.forEach((l) => l());
      };
      return [states[idx], setter];
    },
    useCallback<F extends (...args: any[]) => any>(fn: F) {
      return fn;
    },
    useEffect(effect: () => void | (() => void), deps?: any[]) {
      const idx = effectIndex++;
      const prev = effects[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        pendingEffects.push(() => {
          if (typeof prev?.cleanup === 'function') prev.cleanup();
          effects[idx] = { cleanup: effect(), deps };
        });
      }
    },
    useLayoutEffect(effect: () => void | (() => void), deps?: any[]) {
      dispatcher.useEffect(effect, deps);
    },
    useInsertionEffect(effect: () => void | (() => void), deps?: any[]) {
      dispatcher.useEffect(effect, deps);
    },
  };

  let currentResult: T;
  let rendering = false;
  function render() {
    if (rendering) return;
    rendering = true;
    index = 0;
    effectIndex = 0;
    const reactInternals = (React as any).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;
    const prev = reactInternals.ReactCurrentDispatcher.current;
    reactInternals.ReactCurrentDispatcher.current = dispatcher;
    try {
      currentResult = hookFn();
    } finally {
      reactInternals.ReactCurrentDispatcher.current = prev;
      rendering = false;
    }
    while (pendingEffects.length > 0) {
      pendingEffects.shift()!();
    }
  }

  listeners.push(render);
  render();

  return {
    get result() {
      return currentResult;
    },
  };
}

test('useToggleVote prevents double-tap race and tracks isVoting in-flight state', async () => {
  let resolveVotePromise!: (res: any) => void;
  let callCount = 0;
  const mockClient = {
    toggleVote: async (_id: string, _token: string) => {
      callCount++;
      return new Promise((resolve) => {
        resolveVotePromise = resolve;
      });
    },
  } as any;

  let stateItem = makeItem({ id: 'fr_rapid', hasVoted: false, voteCount: 10 });
  const applyChange = (
    _id: string,
    transform: (item: FeatureRequestItem) => FeatureRequestItem
  ) => {
    stateItem = transform(stateItem);
  };

  const harness = renderTestHook(() => useToggleVote(mockClient, 'test_user_token', applyChange));

  assert.equal(harness.result.isVoting('fr_rapid'), false);
  assert.equal(stateItem.hasVoted, false);
  assert.equal(stateItem.voteCount, 10);

  // First tap: triggers optimistic vote and initiates client request
  harness.result.toggleVote(stateItem);
  assert.equal(callCount, 1);
  assert.equal(stateItem.hasVoted, true);
  assert.equal(stateItem.voteCount, 11);
  assert.equal(harness.result.isVoting('fr_rapid'), true, 'isVoting must be true while in-flight');

  // Second tap while still in-flight (double-tap): must be ignored!
  harness.result.toggleVote(stateItem);
  assert.equal(callCount, 1, 'Rapid second tap must not dispatch a second request');
  assert.equal(harness.result.isVoting('fr_rapid'), true);

  // Server response resolves
  resolveVotePromise({ voted: true, voteCount: 11 });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(harness.result.isVoting('fr_rapid'), false, 'isVoting must clear when resolved');
  assert.equal(stateItem.hasVoted, true);
  assert.equal(stateItem.voteCount, 11);
  assert.equal(callCount, 1);
});

test('useToggleVote rolls back optimistic state on network error and clears isVoting', async () => {
  let rejectVotePromise!: (err: any) => void;
  let callCount = 0;
  const mockClient = {
    toggleVote: async () => {
      callCount++;
      return new Promise((_resolve, reject) => {
        rejectVotePromise = reject;
      });
    },
  } as any;

  let stateItem = makeItem({ id: 'fr_fail', hasVoted: false, voteCount: 42 });
  const applyChange = (
    _id: string,
    transform: (item: FeatureRequestItem) => FeatureRequestItem
  ) => {
    stateItem = transform(stateItem);
  };

  const harness = renderTestHook(() => useToggleVote(mockClient, 'test_user_token', applyChange));

  // Tap: optimistic update applied
  harness.result.toggleVote(stateItem);
  assert.equal(callCount, 1);
  assert.equal(stateItem.hasVoted, true);
  assert.equal(stateItem.voteCount, 43);
  assert.equal(harness.result.isVoting('fr_fail'), true);

  // Reject with error
  rejectVotePromise(new Error('Network disconnected'));
  await new Promise((r) => setTimeout(r, 10));

  // State should be rolled back to pre-tap state
  assert.equal(stateItem.hasVoted, false);
  assert.equal(stateItem.voteCount, 42);
  assert.equal(harness.result.isVoting('fr_fail'), false);
});

test('useToggleVote ignores own requests and empty userToken', () => {
  let callCount = 0;
  const mockClient = {
    toggleVote: async () => {
      callCount++;
      return { voted: true, voteCount: 1 };
    },
  } as any;

  let ownItem = makeItem({ id: 'fr_own', isOwnRequest: true, hasVoted: false, voteCount: 5 });
  const applyChange = (
    _id: string,
    transform: (item: FeatureRequestItem) => FeatureRequestItem
  ) => {
    ownItem = transform(ownItem);
  };

  // With empty user token:
  const noTokenHarness = renderTestHook(() => useToggleVote(mockClient, '', applyChange));
  noTokenHarness.result.toggleVote(ownItem);
  assert.equal(callCount, 0);
  assert.equal(ownItem.hasVoted, false);

  // With own request:
  const harness = renderTestHook(() => useToggleVote(mockClient, 'user_token_123', applyChange));
  harness.result.toggleVote(ownItem);
  assert.equal(callCount, 0);
  assert.equal(ownItem.hasVoted, false);
});

test('useToggleVote ignores whitespace-only, empty, and non-string userToken (#236)', () => {
  let callCount = 0;
  const mockClient = {
    castVote: async () => {
      callCount++;
      return { voted: true, voteCount: 6 };
    },
    removeVote: async () => {
      callCount++;
      return { voted: false, voteCount: 4 };
    },
    toggleVote: async () => {
      callCount++;
      return { voted: true, voteCount: 6 };
    },
  } as any;

  let applyCount = 0;
  let testItem = makeItem({ id: 'fr_not_own', isOwnRequest: false, hasVoted: false, voteCount: 5 });
  const applyChange = (
    _id: string,
    transform: (item: FeatureRequestItem) => FeatureRequestItem
  ) => {
    applyCount++;
    testItem = transform(testItem);
  };

  const invalidTokens = ['', '   ', ' \t \n ', null as any, undefined as any, 12345 as any];
  for (const token of invalidTokens) {
    applyCount = 0;
    callCount = 0;
    const harness = renderTestHook(() => useToggleVote(mockClient, token, applyChange));
    harness.result.toggleVote(testItem);
    assert.equal(callCount, 0, `Expected 0 network calls for token: ${JSON.stringify(token)}`);
    assert.equal(
      applyCount,
      0,
      `Expected 0 optimistic apply calls for token: ${JSON.stringify(token)}`
    );
    assert.equal(testItem.hasVoted, false);
    assert.equal(testItem.voteCount, 5);
    assert.equal(harness.result.isVoting('fr_not_own'), false);
    assert.equal(harness.result.voteError, null);
    assert.equal(harness.result.getVoteError('fr_not_own'), null);
  }
});

test('useToggleVote trims padded userToken for network requests and settlement meta (#236)', async () => {
  const calls: Array<{ action: 'cast' | 'remove'; id: string; token: string }> = [];
  const metas: any[] = [];
  const mockClient = {
    castVote: async (id: string, token: string) => {
      calls.push({ action: 'cast', id, token });
      return { voted: true, voteCount: 6 };
    },
  } as any;

  let testItem = makeItem({ id: 'fr_padded', isOwnRequest: false, hasVoted: false, voteCount: 5 });
  const applyChange = (
    _id: string,
    transform: (item: FeatureRequestItem) => FeatureRequestItem,
    meta?: any
  ) => {
    metas.push(meta);
    testItem = transform(testItem);
  };

  const harness = renderTestHook(() =>
    useToggleVote(mockClient, '   usr_padded_tok   ', applyChange)
  );
  harness.result.toggleVote(testItem);
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].token, 'usr_padded_tok');
  assert.equal(testItem.hasVoted, true);
  assert.equal(testItem.voteCount, 6);
  const settlementMeta = metas.find((m) => m?.isFinal);
  assert.ok(settlementMeta);
  assert.equal(settlementMeta.userToken, 'usr_padded_tok');
});

test('useToggleVote routes hasVoted=false to castVote and hasVoted=true to removeVote', async () => {
  const calls: Array<{ action: 'cast' | 'remove'; id: string; token: string }> = [];
  const mockClient = {
    castVote: async (id: string, token: string) => {
      calls.push({ action: 'cast', id, token });
      return { voted: true, voteCount: 11 };
    },
    removeVote: async (id: string, token: string) => {
      calls.push({ action: 'remove', id, token });
      return { voted: false, voteCount: 10 };
    },
  } as any;

  let stateItem = makeItem({ id: 'fr_route', hasVoted: false, voteCount: 10 });
  const applyChange = (
    _id: string,
    transform: (item: FeatureRequestItem) => FeatureRequestItem
  ) => {
    stateItem = transform(stateItem);
  };

  const harness = renderTestHook(() => useToggleVote(mockClient, 'usr_tok_abc', applyChange));

  // 1. Unvoted item -> dispatches castVote
  harness.result.toggleVote(stateItem);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, [{ action: 'cast', id: 'fr_route', token: 'usr_tok_abc' }]);
  assert.equal(stateItem.hasVoted, true);
  assert.equal(stateItem.voteCount, 11);

  // 2. Voted item -> dispatches removeVote
  harness.result.toggleVote(stateItem);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, [
    { action: 'cast', id: 'fr_route', token: 'usr_tok_abc' },
    { action: 'remove', id: 'fr_route', token: 'usr_tok_abc' },
  ]);
  assert.equal(stateItem.hasVoted, false);
  assert.equal(stateItem.voteCount, 10);
});

test('useToggleVote with real FeedbackClient sends POST on upvote and DELETE on un-vote', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ method: string; url: string; body: any }> = [];

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = init?.method || 'GET';
    requests.push({
      method,
      url: url.toString(),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const voted = method === 'POST';
    return new Response(JSON.stringify({ voted, voteCount: voted ? 6 : 5 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as any;

  try {
    const client = new FeedbackClient({
      baseUrl: 'https://api.cupthread.com',
      appKey: 'app_e2e_vote',
    });

    let stateItem = makeItem({ id: 'fr_e2e', hasVoted: false, voteCount: 5 });
    const applyChange = (
      _id: string,
      transform: (item: FeatureRequestItem) => FeatureRequestItem
    ) => {
      stateItem = transform(stateItem);
    };

    const harness = renderTestHook(() => useToggleVote(client, 'usr_e2e_tok', applyChange));

    // Upvote -> POST
    harness.result.toggleVote(stateItem);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].url, 'https://api.cupthread.com/api/v1/feature-requests/fr_e2e/vote');
    assert.deepEqual(requests[0].body, {
      appKey: 'app_e2e_vote',
      userToken: 'usr_e2e_tok',
    });
    assert.equal(stateItem.hasVoted, true);
    assert.equal(stateItem.voteCount, 6);

    // Un-vote -> DELETE
    harness.result.toggleVote(stateItem);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(requests.length, 2);
    assert.equal(requests[1].method, 'DELETE');
    assert.equal(requests[1].url, 'https://api.cupthread.com/api/v1/feature-requests/fr_e2e/vote');
    assert.deepEqual(requests[1].body, {
      appKey: 'app_e2e_vote',
      userToken: 'usr_e2e_tok',
    });
    assert.equal(stateItem.hasVoted, false);
    assert.equal(stateItem.voteCount, 5);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// Issue #115 — uploads run through the governed upload-session flow
// ---------------------------------------------------------------------------

/**
 * Stubs fetch with a session + slot upload pair, recording every request so a
 * test can assert the two-step flow (create session, then fill the slot).
 */
function stubUploadSession(
  options: {
    sessionStatus?: number;
    slotStatus?: number;
    slotBody?: string;
    sessionBody?: unknown;
  } = {}
) {
  const requests: Array<{
    url: string;
    method: string;
    headers: Record<string, string>;
    body: any;
  }> = [];

  const sessionBody = options.sessionBody ?? {
    session: {
      sessionId: 'ups_1',
      sessionToken: 'cpt_up_token',
      expiresAt: '2026-10-23T13:00:00.000Z',
      maxFileSizeBytes: 10485760,
      maxFiles: 8,
    },
    files: [
      {
        clientFileId: 'screenshot.png',
        uploadId: 'upl_1',
        uploadUrl: '/api/v1/uploads/upl_1',
        maxSizeBytes: 10485760,
      },
    ],
  };

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const requestUrl = url.toString();
    requests.push({
      url: requestUrl,
      method: init?.method || 'GET',
      headers: (init?.headers || {}) as Record<string, string>,
      body: init?.body,
    });

    if (requestUrl.endsWith('/api/v1/uploads/sessions')) {
      return new Response(JSON.stringify(sessionBody), {
        status: options.sessionStatus ?? 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(
      options.slotBody ??
        JSON.stringify({
          uploadId: 'upl_1',
          clientFileId: 'screenshot.png',
          filename: 'screenshot.png',
          contentType: 'image/png',
          sizeBytes: 2048,
          stored: true,
        }),
      {
        status: options.slotStatus ?? 200,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }) as any;

  return { requests };
}

test('uploadAttachment creates a session, then fills its slot with the bearer token', async () => {
  const originalFetch = globalThis.fetch;
  const { requests } = stubUploadSession();

  try {
    const client = new FeedbackClient({
      baseUrl: 'https://api.cupthread.com',
      appKey: 'app_key_abc',
    });

    const attachment = await client.uploadAttachment({
      file: { uri: 'file:///tmp/screenshot.png' },
      filename: 'screenshot.png',
      mimeType: 'image/png',
      size: 2048,
      userToken: 'usr_tok_123',
    });

    assert.equal(requests.length, 2, 'one session request plus one slot upload');

    const [session, slot] = requests;
    assert.equal(session.url, 'https://api.cupthread.com/api/v1/uploads/sessions');
    assert.equal(session.method, 'POST');
    assert.equal(session.headers['X-User-Token'], 'usr_tok_123');
    assert.equal(
      session.headers['Content-Type'],
      'application/json',
      'session creation is a JSON call'
    );
    const sessionPayload = JSON.parse(session.body as string);
    assert.equal(sessionPayload.appKey, 'app_key_abc');
    assert.equal(sessionPayload.purpose, 'feedback_attachment');
    assert.deepEqual(sessionPayload.files, [
      {
        clientFileId: 'screenshot.png',
        filename: 'screenshot.png',
        contentType: 'image/png',
        sizeBytes: 2048,
      },
    ]);

    assert.equal(slot.url, 'https://api.cupthread.com/api/v1/uploads/upl_1');
    assert.equal(slot.method, 'POST');
    assert.equal(slot.headers.Authorization, 'Bearer cpt_up_token');
    assert.equal(
      slot.headers['Content-Type'],
      undefined,
      'fetch must set the multipart boundary itself'
    );
    assert.equal(typeof slot.body.get, 'function', 'slot body must be FormData');

    assert.equal(attachment.uploadId, 'upl_1');
    assert.equal(attachment.key, 'upl_1');
    assert.equal(attachment.kind, 'image');
    assert.equal(attachment.size, 2048);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('uploadAttachment rejects the removed legacy r2 endpoint before any request', async () => {
  const originalFetch = globalThis.fetch;
  const { requests } = stubUploadSession();

  try {
    const client = new FeedbackClient({
      baseUrl: 'https://api.cupthread.com',
      appKey: 'app_key_abc',
    });

    await client.uploadAttachment({
      file: { uri: 'file:///tmp/crash.log' },
      filename: 'crash.log',
      mimeType: 'text/plain',
      size: 4096,
    });

    assert.equal(
      requests.some((request) => request.url.includes('/api/v1/uploads/r2')),
      false,
      'the 410 Gone tombstone must never be called'
    );
    assert.equal(requests[0].url, 'https://api.cupthread.com/api/v1/uploads/sessions');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('uploadAttachment fails locally with file_size_required when a { uri } pick declares no size', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return new Response('{}', { status: 200 });
  }) as any;

  try {
    const client = new FeedbackClient({ baseUrl: 'https://api.cupthread.com', appKey: 'k' });
    await assert.rejects(
      client.uploadAttachment({
        file: { uri: 'file:///tmp/a.png' },
        filename: 'a.png',
        mimeType: 'image/png',
      }),
      (err: any) => {
        assert.ok(err instanceof UploadValidationException);
        assert.equal(err.code, 'file_size_required');
        assert.match(err.message, /size/);
        return true;
      }
    );
    assert.equal(fetchCalls, 0, 'an undeclared size must fail before the network');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('uploadAttachment reads the size from a Blob payload', async () => {
  const originalFetch = globalThis.fetch;
  const { requests } = stubUploadSession();

  try {
    const client = new FeedbackClient({ baseUrl: 'https://api.cupthread.com', appKey: 'k' });
    await client.uploadAttachment({
      file: new Blob(['0123456789'], { type: 'image/png' }),
      filename: 'shot.png',
      mimeType: 'image/png',
    });

    const declared = JSON.parse(requests[0].body as string).files[0];
    assert.equal(declared.sizeBytes, 10, 'the Blob size must be declared to the session');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('uploadAttachment maps a rejected slot to UploadRejectedException with its code', async () => {
  const originalFetch = globalThis.fetch;
  stubUploadSession({
    slotStatus: 413,
    slotBody: JSON.stringify({ error: 'too large', code: 'file_too_large' }),
  });

  try {
    const client = new FeedbackClient({ baseUrl: 'https://api.cupthread.com', appKey: 'k' });
    await assert.rejects(
      client.uploadAttachment({
        file: { uri: 'file:///tmp/a.png' },
        filename: 'a.png',
        mimeType: 'image/png',
        size: 100,
      }),
      (err: any) => {
        assert.ok(err instanceof UploadRejectedException);
        assert.equal(err.status, 413);
        assert.equal(err.code, 'file_too_large');
        // The raw body must stay off `message` (it can reach end-user UI).
        assert.equal(err.message.includes('too large'), false);
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('uploadAttachment maps an unauthenticated request to AuthenticationRequiredException', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 })) as any;

  try {
    const client = new FeedbackClient({ baseUrl: 'https://api.cupthread.com', appKey: 'k' });
    await assert.rejects(
      client.uploadAttachment({
        file: { uri: 'file:///tmp/a.png' },
        filename: 'a.png',
        mimeType: 'image/png',
        size: 100,
      }),
      (err: any) => {
        assert.ok(err instanceof AuthenticationRequiredException);
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('uploadAttachment maps other statuses through the shared pipeline', async () => {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async () => new Response('server exploded', { status: 500 })) as any;
  try {
    const client = new FeedbackClient({ baseUrl: 'https://api.cupthread.com', appKey: 'k' });
    await assert.rejects(
      client.uploadAttachment({
        file: { uri: 'file:///tmp/a.png' },
        filename: 'a.png',
        mimeType: 'image/png',
        size: 100,
      }),
      (err: any) => {
        assert.ok(err instanceof UnexpectedStatusException);
        assert.equal(err.status, 500);
        // The raw body must stay off `message` (it can reach end-user UI);
        // it remains available on `responseBody` for host diagnostics.
        assert.equal(err.message.includes('server exploded'), false);
        assert.equal(err.responseBody, 'server exploded');
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('uploadAttachment reports a malformed session body as InvalidResponseException', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('this is not json {', { status: 200 })) as any;

  try {
    const client = new FeedbackClient({ baseUrl: 'https://api.cupthread.com', appKey: 'k' });
    await assert.rejects(
      client.uploadAttachment({
        file: { uri: 'file:///tmp/a.png' },
        filename: 'a.png',
        mimeType: 'image/png',
        size: 100,
      }),
      (err: any) => {
        assert.ok(err instanceof InvalidResponseException);
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('uploadAttachment throws UnreadableUploadResponseException on a malformed slot body', async () => {
  const originalFetch = globalThis.fetch;
  stubUploadSession({ slotBody: 'not a repairable body {' });

  try {
    const client = new FeedbackClient({ baseUrl: 'https://api.cupthread.com', appKey: 'k' });
    await assert.rejects(
      client.uploadAttachment({
        file: { uri: 'file:///tmp/a.png' },
        filename: 'a.png',
        mimeType: 'image/png',
        size: 100,
      }),
      (err: any) => {
        assert.ok(err instanceof UnreadableUploadResponseException);
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// Issue #8 — async adapter race: resolved token always wins over throwaway identity
// ---------------------------------------------------------------------------

test('UserTokenStore: persisted token wins even if the sync getter was read during load', async () => {
  const EXISTING_TOKEN = 'persisted-token-wins-123';
  const mem: Record<string, string> = { cupthread_user_token_v1: EXISTING_TOKEN };

  const asyncAdapter = {
    getItem: async (key: string) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return mem[key] || null;
    },
    setItem: async (key: string, val: string) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      mem[key] = val;
    },
  };

  const store = new UserTokenStore(asyncAdapter);

  // Simulates the pre-fix provider seeding: sync getter during the load window
  // mints a throwaway in-memory UUID.
  const throwaway = store.token;
  assert.notEqual(throwaway, EXISTING_TOKEN);

  // Resolution must replace the throwaway identity with the persisted token…
  const resolved = await store.getToken();
  assert.equal(resolved, EXISTING_TOKEN);
  // …and the sync getter must now agree with it.
  assert.equal(store.token, EXISTING_TOKEN);
  // The throwaway UUID must never have been persisted.
  assert.equal(mem['cupthread_user_token_v1'], EXISTING_TOKEN);
});

// ---------------------------------------------------------------------------
// Issue #24 — UserProfileScreen websiteUrl scheme allowlist
// ---------------------------------------------------------------------------

test('openSafeLinkUrl opens a safe profile website exactly once with the trimmed URL', () => {
  const opened: string[] = [];
  const opener = (safeUrl: string) => {
    opened.push(safeUrl);
  };

  assert.equal(openSafeLinkUrl('https://example.com', opener), true);
  assert.equal(opened.length, 1);
  assert.equal(opened[0], 'https://example.com');

  // Whitespace and scheme casing are normalized before reaching the opener.
  assert.equal(openSafeLinkUrl('  HTTPS://Example.com/page ', opener), true);
  assert.equal(opened.length, 2);
  assert.equal(opened[1], 'HTTPS://Example.com/page');
});

test('openSafeLinkUrl never opens phone, SMS, intent, or custom deep-link schemes', () => {
  let openCalls = 0;
  const opener = () => {
    openCalls += 1;
  };

  const unsafeUrls = [
    'tel:+18005550199',
    'sms:+18005550199',
    'facetime:+18005550199',
    'intent://share#Intent;end',
    'myapp://deep/link',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    '  tel:+18005550199  ',
  ];

  for (const url of unsafeUrls) {
    assert.equal(openSafeLinkUrl(url, opener), false, `expected ${url} to be rejected`);
  }

  assert.equal(openCalls, 0, 'opener must never be called for unsafe schemes');
});

// ---------------------------------------------------------------------------
// Issue #32 — fetchFeatureRequests user token transport (CWE-598 prevention)
// ---------------------------------------------------------------------------

test('fetchFeatureRequests URL hygiene: token is omitted from query string and sent in X-User-Token header by default', async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = '';
  let capturedHeaders: Record<string, string> = {};

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = url.toString();
    capturedHeaders = (init?.headers || {}) as Record<string, string>;
    if (capturedUrl.includes('/changelog/subscribe')) {
      return new Response(JSON.stringify({ subscribed: true, alreadySubscribed: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ requests: [], total: 0 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as any;

  try {
    const client = new FeedbackClient({
      baseUrl: 'https://api.cupthread.com',
      appKey: 'app_sec_test',
    });

    await client.fetchFeatureRequests({ userToken: 'usr_secret_123' });

    const parsed = new URL(capturedUrl);
    // 1. URL hygiene: query string must NOT contain userToken or token secret
    assert.equal(
      parsed.searchParams.has('userToken'),
      false,
      'URL query must not have userToken parameter'
    );
    assert.equal(
      capturedUrl.includes('usr_secret_123'),
      false,
      'URL must not contain token value anywhere'
    );

    // 2. Header presence: token transmitted via X-User-Token
    assert.equal(
      capturedHeaders['X-User-Token'],
      'usr_secret_123',
      'X-User-Token header must contain token'
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchFeatureRequests transition modes: tokenTransport config and per-call override', async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = '';
  let capturedHeaders: Record<string, string> = {};

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = url.toString();
    capturedHeaders = (init?.headers || {}) as Record<string, string>;
    if (capturedUrl.includes('/changelog/subscribe')) {
      return new Response(JSON.stringify({ subscribed: true, alreadySubscribed: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ requests: [], total: 0 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as any;

  try {
    // Mode: 'both' -> both header and query param present
    const clientBoth = new FeedbackClient({
      baseUrl: 'https://api.cupthread.com',
      appKey: 'app_sec_test',
      tokenTransport: 'both',
    });
    await clientBoth.fetchFeatureRequests({ userToken: 'usr_both_456' });
    let parsed = new URL(capturedUrl);
    assert.equal(parsed.searchParams.get('userToken'), 'usr_both_456');
    assert.equal(capturedHeaders['X-User-Token'], 'usr_both_456');

    // Mode: 'query' -> query param present, header absent
    const clientQuery = new FeedbackClient({
      baseUrl: 'https://api.cupthread.com',
      appKey: 'app_sec_test',
      tokenTransport: 'query',
    });
    await clientQuery.fetchFeatureRequests({ userToken: 'usr_query_789' });
    parsed = new URL(capturedUrl);
    assert.equal(parsed.searchParams.get('userToken'), 'usr_query_789');
    assert.equal(capturedHeaders['X-User-Token'], undefined);

    // Mode: 'header' -> header present, query param absent
    const clientHeader = new FeedbackClient({
      baseUrl: 'https://api.cupthread.com',
      appKey: 'app_sec_test',
      tokenTransport: 'header',
    });
    await clientHeader.fetchFeatureRequests({ userToken: 'usr_header_999' });
    parsed = new URL(capturedUrl);
    assert.equal(parsed.searchParams.has('userToken'), false);
    assert.equal(capturedHeaders['X-User-Token'], 'usr_header_999');

    // Per-call override: client is 'header', call overrides with 'both'
    await clientHeader.fetchFeatureRequests({
      userToken: 'usr_override_111',
      tokenTransport: 'both',
    });
    parsed = new URL(capturedUrl);
    assert.equal(parsed.searchParams.get('userToken'), 'usr_override_111');
    assert.equal(capturedHeaders['X-User-Token'], 'usr_override_111');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchFeatureRequests regression guard: query parameters (appKey, limit, offset, q, versionId) still round-trip', async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = '';

  globalThis.fetch = (async (url: string | URL | Request) => {
    capturedUrl = url.toString();
    if (capturedUrl.includes('/changelog/subscribe')) {
      return new Response(JSON.stringify({ subscribed: true, alreadySubscribed: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ requests: [], total: 0 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as any;

  try {
    const client = new FeedbackClient({
      baseUrl: 'https://api.cupthread.com',
      appKey: 'app_roundtrip',
    });

    await client.fetchFeatureRequests({
      userToken: 'usr_secret_123',
      limit: 30,
      offset: 60,
      query: 'bluetooth audio',
      versionId: 'v1.5.0',
    });

    const parsed = new URL(capturedUrl);
    assert.equal(parsed.searchParams.get('appKey'), 'app_roundtrip');
    assert.equal(parsed.searchParams.get('limit'), '30');
    assert.equal(parsed.searchParams.get('offset'), '60');
    assert.equal(parsed.searchParams.get('q'), 'bluetooth audio');
    assert.equal(parsed.searchParams.get('versionId'), 'v1.5.0');
    assert.equal(parsed.searchParams.has('userToken'), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchFeatureRequests: absent or empty userToken does not serialize literal undefined or empty param', async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = '';
  let capturedHeaders: Record<string, string> = {};

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = url.toString();
    capturedHeaders = (init?.headers || {}) as Record<string, string>;
    if (capturedUrl.includes('/changelog/subscribe')) {
      return new Response(JSON.stringify({ subscribed: true, alreadySubscribed: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ requests: [], total: 0 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as any;

  try {
    const client = new FeedbackClient({
      baseUrl: 'https://api.cupthread.com',
      appKey: 'app_empty_tok',
      tokenTransport: 'both',
    });

    // Empty string
    await client.fetchFeatureRequests({ userToken: '' });
    let parsed = new URL(capturedUrl);
    assert.equal(parsed.searchParams.has('userToken'), false);
    assert.equal(capturedHeaders['X-User-Token'], undefined);

    // undefined token (e.g. from JS consumer)
    await client.fetchFeatureRequests({ userToken: undefined as any });
    parsed = new URL(capturedUrl);
    assert.equal(parsed.searchParams.has('userToken'), false);
    assert.equal(capturedUrl.includes('undefined'), false);
    assert.equal(capturedHeaders['X-User-Token'], undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchFeatureRequests & request normalize whitespace userToken (#214)', async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = '';
  let capturedHeaders: Record<string, string> = {};

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = url.toString();
    const headersBag = new Headers(init?.headers);
    capturedHeaders = {};
    headersBag.forEach((value: string, key: string) => {
      capturedHeaders[key.toLowerCase()] = value;
    });
    if (capturedUrl.includes('/changelog/subscribe')) {
      return new Response(JSON.stringify({ subscribed: true, alreadySubscribed: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ requests: [], total: 0 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as any;

  try {
    const client = new FeedbackClient({
      baseUrl: 'https://api.cupthread.com',
      appKey: 'app_norm_tok',
    });

    // 1. Whitespace-only userToken with default header transport omits X-User-Token
    await client.fetchFeatureRequests({ userToken: '   \t\n  ' });
    let parsed = new URL(capturedUrl);
    assert.equal(parsed.searchParams.has('userToken'), false);
    assert.equal(capturedHeaders['x-user-token'], undefined);

    // 2. Whitespace-only userToken with query transport omits userToken from query
    await client.fetchFeatureRequests({ userToken: '   ', tokenTransport: 'query' });
    parsed = new URL(capturedUrl);
    assert.equal(parsed.searchParams.has('userToken'), false);
    assert.equal(capturedHeaders['x-user-token'], undefined);

    // 3. Whitespace-only userToken with both transport omits both
    await client.fetchFeatureRequests({ userToken: '   \r\n  ', tokenTransport: 'both' });
    parsed = new URL(capturedUrl);
    assert.equal(parsed.searchParams.has('userToken'), false);
    assert.equal(capturedHeaders['x-user-token'], undefined);

    // 4. Padded userToken with header transport trims X-User-Token
    await client.fetchFeatureRequests({
      userToken: '   usr_padded_header_123   ',
      tokenTransport: 'header',
    });
    parsed = new URL(capturedUrl);
    assert.equal(parsed.searchParams.has('userToken'), false);
    assert.equal(capturedHeaders['x-user-token'], 'usr_padded_header_123');

    // 5. Padded userToken with query transport trims query param
    await client.fetchFeatureRequests({
      userToken: '   usr_padded_query_456   ',
      tokenTransport: 'query',
    });
    parsed = new URL(capturedUrl);
    assert.equal(parsed.searchParams.get('userToken'), 'usr_padded_query_456');
    assert.equal(capturedHeaders['x-user-token'], undefined);

    // 6. Padded userToken with both transport trims both
    await client.fetchFeatureRequests({
      userToken: '   usr_padded_both_789   ',
      tokenTransport: 'both',
    });
    parsed = new URL(capturedUrl);
    assert.equal(parsed.searchParams.get('userToken'), 'usr_padded_both_789');
    assert.equal(capturedHeaders['x-user-token'], 'usr_padded_both_789');

    // 7. Generic request dispatcher suppresses whitespace-only tokens across endpoints
    await client.subscribeToChangelog('alex@example.com', '   \t\t   ');
    assert.equal(capturedHeaders['x-user-token'], undefined);

    // 8. Generic request dispatcher trims padded tokens across endpoints
    await client.subscribeToChangelog('alex@example.com', '   usr_changelog_tok   ');
    assert.equal(capturedHeaders['x-user-token'], 'usr_changelog_tok');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
