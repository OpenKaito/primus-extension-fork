import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.chrome = {
  storage: {
    local: {
      get: async (keys) =>
        Object.fromEntries(keys.filter((k) => store.has(k)).map((k) => [k, store.get(k)])),
      set: async (entries) => {
        for (const [k, v] of Object.entries(entries)) store.set(k, v);
      },
      remove: async (keys) => {
        for (const k of keys) store.delete(k);
      },
    },
  },
};

const mod = await import('./detachedAttestation.js');
const {
  ATTESTATION_OUTCOMES_KEY,
  DETACHED_ATTESTATION_KEY,
  clearDetachedAttestation,
  detachFromClosedTab,
  hasLiveDetachedAttestation,
  isFinalSdkMessage,
  shouldIgnoreAlgorithmReply,
  registerAttestationRequest,
  markCurrentAttestationRequest,
  recordDetachedOutcome,
  registerAlgorithmRequester,
  resumeDetachedAttestation,
  isAttestationStartAbandoned,
  CANCELED_REQUEST_KEY,
} = mod;
const { PAGE_DECODE_PHASE, PAGE_DECODE_SESSION_KEY } = await import('./attestationState.js');

const algorithmCalls = [];
const processAlgorithmReq = (req) => algorithmCalls.push(req.reqMethodName);
const sdkMessage = (name, params) => ({ type: 'padoZKAttestationJSSDK', name, params });
const attesting = (requestid, kaitoRequestId) => {
  store.set(PAGE_DECODE_SESSION_KEY, { phase: PAGE_DECODE_PHASE.ATTESTING, requestid });
  store.set(
    'padoZKAttestationJSSDKAttestationPresetParams',
    JSON.stringify({ requestid, kaitoRequestId }),
  );
  store.set(ATTESTATION_OUTCOMES_KEY, {
    ...(store.get(ATTESTATION_OUTCOMES_KEY) || {}),
    [requestid]: { requestid, kaitoRequestId, pending: true, at: Date.now() },
  });
};
const outcomes = () => store.get(ATTESTATION_OUTCOMES_KEY) || {};

describe('detached attestation', () => {
  beforeEach(async () => {
    await clearDetachedAttestation();
    store.clear();
    algorithmCalls.length = 0;
    registerAlgorithmRequester(processAlgorithmReq);
  });

  it('does not detach unless the session is attesting', async () => {
    store.set(PAGE_DECODE_SESSION_KEY, { phase: PAGE_DECODE_PHASE.CAPTURING, requestid: 'r1' });
    assert.equal(await detachFromClosedTab(), false);
    assert.equal(store.has(DETACHED_ATTESTATION_KEY), false);
  });

  it('detaches once, records the final result with the host request id, and marks it done', async () => {
    attesting('r1', 'k1');
    assert.equal(await detachFromClosedTab(), true);
    assert.equal(await detachFromClosedTab(), true);
    assert.equal(store.get(DETACHED_ATTESTATION_KEY).kaitoRequestId, 'k1');
    assert.equal(await recordDetachedOutcome(sdkMessage('getAttestationRes', { result: true }), 'r1'), false);
    assert.equal(
      await recordDetachedOutcome(sdkMessage('startAttestationRes', { result: true, data: { a: 1 } }), 'r1'),
      true,
    );
    assert.deepEqual(outcomes().r1.params, { result: true, data: { a: 1 } });
    assert.equal(outcomes().r1.kaitoRequestId, 'k1');
    assert.equal(store.get(DETACHED_ATTESTATION_KEY).done, true);
    assert.equal(await recordDetachedOutcome(sdkMessage('startAttestationRes', { result: false }), 'r1'), false);
  });

  it('records the result even when it arrives before the tab close is noticed', async () => {
    attesting('r1', 'k1');
    assert.equal(
      await recordDetachedOutcome(sdkMessage('startAttestationRes', { result: true, data: {} }), 'r1'),
      true,
    );
    store.set(PAGE_DECODE_SESSION_KEY, { phase: PAGE_DECODE_PHASE.TERMINAL, requestid: 'r1' });
    assert.equal(await detachFromClosedTab(), true);
    assert.equal(outcomes().r1.kaitoRequestId, 'k1');
  });

  it('lets a real result replace a transient error but never a final one', async () => {
    attesting('r1', 'k1');
    await detachFromClosedTab();
    await recordDetachedOutcome(
      sdkMessage('startAttestationRes', { result: false, errorData: { desc: 'algorithm has not been initialized' } }),
      'r1',
    );
    assert.equal(outcomes().r1.transient, true);
    assert.notEqual(store.get(DETACHED_ATTESTATION_KEY).done, true);
    await recordDetachedOutcome(sdkMessage('startAttestationRes', { result: true, data: { ok: 1 } }), 'r1');
    assert.equal(outcomes().r1.transient, false);
    assert.deepEqual(outcomes().r1.params.data, { ok: 1 });
  });

  it('ignores replies from another request while detached', async () => {
    attesting('r1', 'k1');
    await detachFromClosedTab();
    assert.equal(await shouldIgnoreAlgorithmReply('r-old'), true);
    assert.equal(await recordDetachedOutcome(sdkMessage('startAttestationRes', { result: false }), 'r-old'), false);
    assert.equal(outcomes()['r-old'], undefined);
  });

  it('keeps earlier outcomes when a new attestation starts', async () => {
    attesting('r1', 'k1');
    await recordDetachedOutcome(sdkMessage('startAttestationRes', { result: true, data: {} }), 'r1');
    await clearDetachedAttestation();
    attesting('r2', 'k2');
    await recordDetachedOutcome(sdkMessage('startAttestationRes', { result: false }), 'r2');
    assert.deepEqual(Object.keys(outcomes()).sort(), ['r1', 'r2']);
  });

  it('keeps the host request id even after the preset params are gone', async () => {
    await registerAttestationRequest('r1', 'k1');
    store.set(PAGE_DECODE_SESSION_KEY, { phase: PAGE_DECODE_PHASE.ATTESTING, requestid: 'r1' });
    assert.equal(outcomes().r1.pending, true);
    assert.equal(
      await recordDetachedOutcome(sdkMessage('startAttestationRes', { result: true, data: {} }), 'r1'),
      true,
    );
    assert.equal(outcomes().r1.kaitoRequestId, 'k1');
    assert.equal(outcomes().r1.pending, undefined);
  });

  it('ignores late replies from a finished request once a new one is running', async () => {
    attesting('r1', 'k1');
    await recordDetachedOutcome(sdkMessage('startAttestationRes', { result: true, data: {} }), 'r1');
    attesting('r2', 'k2');
    assert.equal(await shouldIgnoreAlgorithmReply('r1'), true);
    assert.equal(await shouldIgnoreAlgorithmReply('r2'), false);
  });

  it('does not register or keep results of runs that carry no host request id', async () => {
    await registerAttestationRequest('r8', undefined);
    assert.equal(outcomes().r8, undefined);
    store.set(PAGE_DECODE_SESSION_KEY, { phase: PAGE_DECODE_PHASE.ATTESTING, requestid: 'r9' });
    assert.equal(
      await recordDetachedOutcome(sdkMessage('startAttestationRes', { result: true, data: { x: 1 } }), 'r9'),
      false,
    );
    assert.equal(outcomes().r9, undefined);
  });

  it('drops outcomes older than ten minutes', async () => {
    store.set(ATTESTATION_OUTCOMES_KEY, {
      old: { requestid: 'old', at: Date.now() - 11 * 60 * 1000, params: { result: true } },
    });
    attesting('r1', 'k1');
    await recordDetachedOutcome(sdkMessage('startAttestationRes', { result: false }), 'r1');
    assert.deepEqual(Object.keys(outcomes()), ['r1']);
  });

  it('treats only failed getAttestationRes and any startAttestationRes as final', () => {
    assert.equal(isFinalSdkMessage(sdkMessage('getAttestationRes', { result: false })), true);
    assert.equal(isFinalSdkMessage(sdkMessage('getAttestationRes', { result: true })), false);
    assert.equal(isFinalSdkMessage(sdkMessage('startAttestationRes', { result: false })), true);
    assert.equal(isFinalSdkMessage(sdkMessage('initAttestationRes', { result: true })), false);
  });

  it('resumes polling a pending detachment in a fresh worker and expires old ones', async () => {
    const fresh = await import('./detachedAttestation.js?fresh-worker');
    store.set(fresh.DETACHED_ATTESTATION_KEY, { requestid: 'r1', at: Date.now() });
    assert.equal(await fresh.resumeDetachedAttestation(), true);
    const calls = [];
    fresh.registerAlgorithmRequester((req) => calls.push(req.reqMethodName));
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.ok(calls.includes('getAttestationResult'));
    await fresh.clearDetachedAttestation();
    store.set(DETACHED_ATTESTATION_KEY, { requestid: 'r1', at: Date.now() - 7 * 60 * 1000 });
    assert.equal(await hasLiveDetachedAttestation(), false);
    assert.equal(await resumeDetachedAttestation(), true);
    await clearDetachedAttestation();
  });

  it('does not detach a run that carries no host request id', async () => {
    store.set(PAGE_DECODE_SESSION_KEY, { phase: PAGE_DECODE_PHASE.ATTESTING, requestid: 'r7' });
    assert.equal(await detachFromClosedTab(), false);
    assert.equal(store.has(DETACHED_ATTESTATION_KEY), false);
  });

  it('ignores replies from an earlier request once a newer one has started', async () => {
    await markCurrentAttestationRequest('r2');
    assert.equal(await shouldIgnoreAlgorithmReply('r1'), true);
    assert.equal(await shouldIgnoreAlgorithmReply('r2'), false);
  });

  it('does not detach without a way to poll the algorithm', async () => {
    attesting('r1', 'k1');
    const fresh = await import('./detachedAttestation.js?no-requester');
    assert.equal(await fresh.detachFromClosedTab(), false);
  });

  it('abandons a start that was canceled or that a newer start superseded', async () => {
    store.set('kaitoCurrentAttestationRequestid', 'a');
    assert.equal(await isAttestationStartAbandoned('a'), false);
    store.set(CANCELED_REQUEST_KEY, 'b');
    assert.equal(await isAttestationStartAbandoned('a'), false);
    store.set('kaitoCurrentAttestationRequestid', 'b');
    assert.equal(await isAttestationStartAbandoned('a'), true);
    store.set(CANCELED_REQUEST_KEY, 'a');
    store.set('kaitoCurrentAttestationRequestid', 'a');
    assert.equal(await isAttestationStartAbandoned('a'), true);
    assert.equal(await isAttestationStartAbandoned(undefined), false);
  });
});
