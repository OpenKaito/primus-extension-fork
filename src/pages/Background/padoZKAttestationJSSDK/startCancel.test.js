import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const stubs = (globalThis.__sdkStubs = {
  ids: [],
  templateLookups: [],
  captures: [],
});

const STUB_SOURCES = {
  uuid: `export const v4 = () => globalThis.__sdkStubs.ids.shift();`,
  '@/services/api/config': `export const getSysConfig = async () => ({ rc: 1 }); export const getProofTypes = async () => ({ rc: 1 });`,
  '@/services/api/usertracker': `export const eventReport = () => {};`,
  '@/services/api/devconsole': `export const queryTemplateById = (id) => new Promise((resolve, reject) => globalThis.__sdkStubs.templateLookups.push({ id, resolve, reject }));`,
  '@/config/attestation': `export const ALLVERIFICATIONCONTENTTYPEEMAP = {};`,
  '@/config/envConstants': `export const updateAlgoUrl = () => {};`,
  '@/config/chain': `export const CURENV = 'test'; export const ONCHAINLIST = []; export const EASINFOMAP = {};`,
  '@/config/constants': `export const STARTOFFLINETIMEOUT = 1; export const padoExtensionVersion = 'test';`,
  '../pageDecode/index.js': `export const pageDecodeMsgListener = async (request) => { const { name, operation, params } = request; globalThis.__sdkStubs.captures.push({ name, operation, requestid: params.requestid, kaitoRequestId: params.kaitoRequestId }); };`,
  './brevis': `export const attestBrevisFn = () => {};`,
  './utils': `export const schemaNameFn = () => ''; export const getAlgoApi = async (key) => 'wss://' + key;`,
  '../lumaMonadEvent/index.js': `export const templateIdForMonad = 'monad'; export const monadCalculations = undefined;`,
  '../utils/handleError.js': `export const getErrorMsgTitleFn = async () => '';`,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier in STUB_SOURCES)
      return { url: `stub:${specifier}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('stub:')) {
      return {
        format: 'module',
        source: STUB_SOURCES[url.slice(5)],
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const store = new Map();
const tabMessages = [];
globalThis.chrome = {
  storage: {
    local: {
      get: async (keys) => {
        const list = typeof keys === 'string' ? [keys] : keys;
        return Object.fromEntries(
          list.filter((k) => store.has(k)).map((k) => [k, store.get(k)])
        );
      },
      set: async (entries) => {
        for (const [k, v] of Object.entries(entries)) store.set(k, v);
      },
      remove: async (keys) => {
        for (const k of typeof keys === 'string' ? [keys] : keys)
          store.delete(k);
      },
    },
  },
  tabs: {
    sendMessage: (tabId, message) => tabMessages.push({ tabId, message }),
    onRemoved: { addListener: () => {} },
  },
  runtime: { sendMessage: () => {} },
};

const { padoZKAttestationJSSDKMsgListener } = await import('./index.js');
const CANCELED_REQUEST_KEY = 'kaitoCanceledAttestationRequestid';

const DAPP_TAB_ID = 7;
const CAPTURE_B = {
  name: 'init',
  operation: 'attest',
  requestid: 'req-B',
  kaitoRequestId: 'kaito-B',
};
const VALID_TEMPLATE = {
  rc: 0,
  result: {
    id: 'tpl',
    name: 'name',
    description: 'description',
    category: 'category',
    dataSource: 'x',
    dataPageTemplate: JSON.stringify({ baseUrl: 'https://x.com/home' }),
    dataSourceTemplate: JSON.stringify([
      {
        requestTemplate: {
          host: 'x.com',
          targetUrlExpression: 'https://x.com/i/api/graphql/viewer',
          targetUrlType: 'REGX',
          method: 'GET',
        },
        responseTemplate: [
          {
            resolver: { type: 'JSON_PATH', expression: '$.data.id' },
            valueType: 'string',
            fieldType: 'FIELD_REVEAL',
            feilds: [{ key: 'id' }],
          },
        ],
      },
    ]),
    sslCipherSuite: 'ECDHE-RSA-AES128-GCM-SHA256',
  },
};

const startRequest = (kaitoRequestId) => ({
  name: 'startAttestation',
  params: {
    sdkVersion: '1.0.0',
    kaitoRequestId,
    attRequest: { attTemplateID: 'tpl', userAddress: '0xabc', appId: 'app' },
    appSignature: 'sig',
  },
});

const start = (kaitoRequestId) =>
  padoZKAttestationJSSDKMsgListener(
    startRequest(kaitoRequestId),
    { tab: { id: DAPP_TAB_ID } },
    () => {},
    undefined,
    undefined,
    () => {}
  );

const flush = async () => {
  for (let i = 0; i < 50; i++)
    await new Promise((resolve) => setImmediate(resolve));
};

const lookupFor = async (index) => {
  for (let i = 0; i < 50 && !stubs.templateLookups[index]; i++) await flush();
  assert.ok(
    stubs.templateLookups[index],
    `template lookup #${index} was not issued`
  );
  return stubs.templateLookups[index];
};

const sdkErrors = () =>
  tabMessages.filter((m) => m.message?.params?.errorData?.code === '00012');

const cancelThenRestart = async (settleFirst) => {
  const first = start('kaito-A');
  const lookupA = await lookupFor(0);
  store.set(CANCELED_REQUEST_KEY, 'req-A');
  const second = start('kaito-B');
  const lookupB = await lookupFor(1);
  settleFirst(lookupA);
  await first;
  await flush();
  assert.deepEqual(stubs.captures, []);
  lookupB.resolve(VALID_TEMPLATE);
  await second;
  await flush();
};

describe('startAttestation canceled while its template lookup is pending', () => {
  beforeEach(() => {
    store.clear();
    store.set('padoZKAttestationJSSDKDappTabId', DAPP_TAB_ID);
    tabMessages.length = 0;
    stubs.templateLookups.length = 0;
    stubs.captures.length = 0;
    stubs.ids.splice(0, stubs.ids.length, 'req-A', 'req-B');
  });

  it('a late successful template for A neither captures nor reports; B captures', async () => {
    await cancelThenRestart((lookupA) => lookupA.resolve(VALID_TEMPLATE));
    assert.deepEqual(stubs.captures, [CAPTURE_B]);
    assert.deepEqual(sdkErrors(), []);
  });

  it('a late failed template for A sends no 00012 to the tab; B captures', async () => {
    await cancelThenRestart((lookupA) => lookupA.resolve({ rc: -1 }));
    assert.deepEqual(sdkErrors(), []);
    assert.deepEqual(stubs.captures, [CAPTURE_B]);
  });

  it('a late unparsable template for A sends no 00012 to the tab; B captures', async () => {
    await cancelThenRestart((lookupA) =>
      lookupA.resolve({
        rc: 0,
        result: { dataSourceTemplate: 'not json', dataPageTemplate: '{}' },
      })
    );
    assert.deepEqual(sdkErrors(), []);
    assert.deepEqual(stubs.captures, [CAPTURE_B]);
  });

  it('a cancel alone stops A when its template arrives late', async () => {
    for (const response of [VALID_TEMPLATE, { rc: -1 }]) {
      tabMessages.length = 0;
      stubs.templateLookups.length = 0;
      stubs.ids.splice(0, stubs.ids.length, 'req-A');
      const run = start('kaito-A');
      const lookupA = await lookupFor(0);
      store.set(CANCELED_REQUEST_KEY, 'req-A');
      lookupA.resolve(response);
      await run;
      await flush();
      assert.deepEqual(stubs.captures, []);
      assert.deepEqual(sdkErrors(), []);
    }
  });

  it('an uncanceled request with an invalid template still reports 00012', async () => {
    const run = start('kaito-A');
    (await lookupFor(0)).resolve({ rc: -1 });
    await run;
    await flush();
    assert.equal(sdkErrors().length, 1);
  });
});
