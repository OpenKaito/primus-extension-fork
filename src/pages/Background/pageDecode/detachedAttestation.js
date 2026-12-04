import {
  PAGE_DECODE_PHASE,
  PAGE_DECODE_SESSION_KEY,
  createSerialQueue,
} from './attestationState.js';

export const DETACHED_ATTESTATION_KEY = 'kaitoDetachedAttestation';
export const ATTESTATION_OUTCOMES_KEY = 'kaitoAttestationOutcomes';

const RESULT_POLL_INTERVAL_MS = 1000;
const DETACHED_MAX_MS = 6 * 60 * 1000;
const MAX_KEPT_OUTCOMES = 5;
const OUTCOME_TTL_MS = 10 * 60 * 1000;
const FINAL_MESSAGE_NAMES = ['startAttestationRes', 'getAttestationRes'];
const TRANSIENT_ERROR_MARKERS = [
  'can not re-run online',
  'has not been initialized',
];
const PRESET_PARAMS_KEY = 'padoZKAttestationJSSDKAttestationPresetParams';
const CURRENT_REQUEST_KEY = 'kaitoCurrentAttestationRequestid';
export const CANCELED_REQUEST_KEY = 'kaitoCanceledAttestationRequestid';

const queue = createSerialQueue();
let algorithmRequester = null;
let pollTimer = null;
let pollRequestid = null;
let resumeOnRegister = false;

const stopPolling = () => {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
};

const startPolling = (requestid) => {
  stopPolling();
  pollRequestid = requestid;
  pollTimer = setInterval(() => {
    void pollTick();
  }, RESULT_POLL_INTERVAL_MS);
};

export const registerAlgorithmRequester = (processAlgorithmReq) => {
  if (typeof processAlgorithmReq === 'function') {
    algorithmRequester = processAlgorithmReq;
    if (resumeOnRegister) {
      resumeOnRegister = false;
      startPolling(pollRequestid);
    }
  }
};

const readState = async () => {
  const stored = await chrome.storage.local.get([
    PAGE_DECODE_SESSION_KEY,
    DETACHED_ATTESTATION_KEY,
    ATTESTATION_OUTCOMES_KEY,
    PRESET_PARAMS_KEY,
  ]);
  let preset = {};
  try {
    preset = JSON.parse(stored[PRESET_PARAMS_KEY] || '{}');
  } catch (error) {
    preset = {};
  }
  return {
    session: stored[PAGE_DECODE_SESSION_KEY],
    detached: stored[DETACHED_ATTESTATION_KEY],
    outcomes: stored[ATTESTATION_OUTCOMES_KEY] || {},
    preset,
  };
};

const isTransientError = (errorData) => {
  if (!errorData || typeof errorData !== 'object') {
    return false;
  }
  const blob = JSON.stringify(errorData).toLowerCase();
  return TRANSIENT_ERROR_MARKERS.some((marker) => blob.includes(marker));
};

export const isFinalSdkMessage = (message) =>
  Boolean(
    message &&
      message.type === 'padoZKAttestationJSSDK' &&
      FINAL_MESSAGE_NAMES.includes(message.name) &&
      !(message.name === 'getAttestationRes' && message.params?.result)
  );

const keepNewest = (outcomes) => {
  const now = Date.now();
  return Object.fromEntries(
    Object.entries(outcomes)
      .filter(([, entry]) => now - entry.at <= OUTCOME_TTL_MS)
      .sort(([, a], [, b]) => b.at - a.at)
      .slice(0, MAX_KEPT_OUTCOMES)
  );
};

const writeOutcome = async (message, sourceRequestid, final) => {
  const { session, detached, outcomes, preset } = await readState();
  const requestid = sourceRequestid;
  if (!requestid) {
    return false;
  }
  const liveDetached = detached && !detached.done ? detached : null;
  if (liveDetached && liveDetached.requestid !== requestid) {
    return false;
  }
  const existing = outcomes[requestid];
  const successReplacesFailure =
    Boolean(message.params?.result) && existing && !existing.params?.result;
  if (
    existing &&
    !existing.transient &&
    !existing.pending &&
    !successReplacesFailure
  ) {
    return false;
  }
  const detachedForRequest =
    liveDetached && liveDetached.requestid === requestid ? liveDetached : null;
  if (!existing && !detachedForRequest) {
    return false;
  }
  const transient =
    !final &&
    !message.params?.result &&
    isTransientError(message.params?.errorData);
  const kaitoRequestId =
    existing?.kaitoRequestId ?? detachedForRequest?.kaitoRequestId;
  if (!kaitoRequestId) {
    return false;
  }
  const nextOutcomes = keepNewest({
    ...outcomes,
    [requestid]: {
      requestid,
      kaitoRequestId,
      name: message.name,
      params: message.params,
      transient,
      at: Date.now(),
    },
  });
  const completesDetachment = Boolean(liveDetached && !transient);
  if (completesDetachment) {
    stopPolling();
  }
  await chrome.storage.local.set({
    [ATTESTATION_OUTCOMES_KEY]: nextOutcomes,
    ...(completesDetachment
      ? { [DETACHED_ATTESTATION_KEY]: { ...liveDetached, done: true } }
      : {}),
  });
  return true;
};

export const recordDetachedOutcome = (message, sourceRequestid, options) => {
  if (!isFinalSdkMessage(message)) {
    return Promise.resolve(false);
  }
  return queue.run(() =>
    writeOutcome(message, sourceRequestid, Boolean(options?.final))
  );
};

export const isAttestingSession = async () => {
  const { session } = await readState();
  return (
    session?.phase === PAGE_DECODE_PHASE.ATTESTING && Boolean(session.requestid)
  );
};

export const hasDetachedAttestation = async () => {
  const { detached } = await readState();
  return Boolean(detached);
};

export const registerAttestationRequest = (requestid, kaitoRequestId) =>
  queue.run(async () => {
    if (!requestid || !kaitoRequestId) {
      return;
    }
    const { outcomes } = await readState();
    await chrome.storage.local.set({
      [ATTESTATION_OUTCOMES_KEY]: keepNewest({
        ...outcomes,
        [requestid]: {
          requestid,
          kaitoRequestId,
          pending: true,
          at: Date.now(),
        },
      }),
    });
  });

export const markCurrentAttestationRequest = (requestid) =>
  queue.run(() =>
    chrome.storage.local.set({ [CURRENT_REQUEST_KEY]: requestid })
  );

export const isAttestationStartAbandoned = async (requestid) => {
  if (!requestid) {
    return false;
  }
  const { [CANCELED_REQUEST_KEY]: canceled, [CURRENT_REQUEST_KEY]: current } =
    await chrome.storage.local.get([CANCELED_REQUEST_KEY, CURRENT_REQUEST_KEY]);
  return canceled === requestid || (Boolean(current) && current !== requestid);
};

export const shouldIgnoreAlgorithmReply = async (requestid) => {
  if (!requestid) {
    return false;
  }
  const { [CURRENT_REQUEST_KEY]: current } = await chrome.storage.local.get([
    CURRENT_REQUEST_KEY,
  ]);
  if (current && requestid !== current) {
    return true;
  }
  const { session, detached, outcomes } = await readState();
  if (detached && !detached.done && requestid !== detached.requestid) {
    return true;
  }
  const recorded = outcomes[requestid];
  return Boolean(
    recorded &&
      !recorded.pending &&
      !recorded.transient &&
      session?.requestid !== requestid
  );
};

export const hasLiveDetachedAttestation = async () => {
  const { detached } = await readState();
  return Boolean(
    detached && !detached.done && Date.now() - detached.at <= DETACHED_MAX_MS
  );
};

const stopAlgorithmIfStillCurrent = (session) => {
  if (pollRequestid && session?.requestid === pollRequestid) {
    algorithmRequester?.({ reqMethodName: 'stop' });
  }
};

const pollTick = async () => {
  const { session, detached } = await readState();
  if (!detached) {
    stopPolling();
    stopAlgorithmIfStillCurrent(session);
    return;
  }
  if (detached.done || detached.requestid !== pollRequestid) {
    stopPolling();
    return;
  }
  if (Date.now() - detached.at > DETACHED_MAX_MS) {
    stopPolling();
    stopAlgorithmIfStillCurrent(session);
    await recordDetachedOutcome(
      {
        type: 'padoZKAttestationJSSDK',
        name: 'startAttestationRes',
        params: {
          result: false,
          errorData: {
            title: '',
            desc: 'detached attestation timed out',
            code: '00002',
          },
        },
      },
      detached.requestid
    );
    return;
  }
  algorithmRequester?.({ reqMethodName: 'getAttestationResult', params: {} });
};

export const resumeDetachedAttestation = () =>
  queue.run(async () => {
    const { detached, outcomes } = await readState();
    const pruned = keepNewest(outcomes);
    if (Object.keys(pruned).length !== Object.keys(outcomes).length) {
      await chrome.storage.local.set({ [ATTESTATION_OUTCOMES_KEY]: pruned });
    }
    if (!detached || detached.done || pollTimer !== null) {
      return false;
    }
    const recorded = outcomes[detached.requestid];
    if (recorded && !recorded.pending && !recorded.transient) {
      await chrome.storage.local.set({
        [DETACHED_ATTESTATION_KEY]: { ...detached, done: true },
      });
      return false;
    }
    if (algorithmRequester) {
      startPolling(detached.requestid);
    } else {
      pollRequestid = detached.requestid;
      resumeOnRegister = true;
    }
    return true;
  });

export const detachFromClosedTab = () =>
  queue.run(async () => {
    const { session, detached, outcomes, preset } = await readState();
    if (!session?.requestid) {
      return false;
    }
    if (detached?.requestid === session.requestid) {
      return true;
    }
    const recorded = outcomes[session.requestid];
    if (recorded && !recorded.transient && !recorded.pending) {
      return true;
    }
    const kaitoRequestId =
      recorded?.kaitoRequestId ??
      (preset.requestid === session.requestid
        ? preset.kaitoRequestId
        : undefined);
    if (
      session.phase !== PAGE_DECODE_PHASE.ATTESTING ||
      !algorithmRequester ||
      !kaitoRequestId
    ) {
      return false;
    }
    await chrome.storage.local.set({
      [DETACHED_ATTESTATION_KEY]: {
        requestid: session.requestid,
        kaitoRequestId,
        at: Date.now(),
      },
    });
    startPolling(session.requestid);
    return true;
  });

export const clearDetachedAttestation = () =>
  queue.run(async () => {
    stopPolling();
    await chrome.storage.local.remove([DETACHED_ATTESTATION_KEY]);
  });
