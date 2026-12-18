'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');

const {
  ModelCatalogStore,
  parseListModelsResponse,
  expandModels,
  formatModelSummary,
} = require('../src/model-catalog');
const { createRelayServer } = require('../src/relay-server');
const { renderDashboardHtml } = require('../src/dashboard');

function makeProtoModel({
  id,
  version = '3.0',
  displayName,
  desc = '',
  inTok = 1048576,
  outTok = 65536,
  methods = ['generateContent', 'countTokens'],
  defaultLevel = null,
  supportedLevels = null,
  tags = [10, 17],
  richDesc = '',
}) {
  const row = [];
  row[0] = `models/${id}`;
  row[2] = version;
  row[3] = displayName || id;
  row[4] = desc || displayName || id;
  row[5] = inTok;
  row[6] = outTok;
  row[7] = methods;
  if (richDesc) {
    row[38] = [];
    row[38][9] = richDesc;
  }
  if (defaultLevel !== null || Array.isArray(supportedLevels)) {
    row[71] = [null, null, null, 0, null, defaultLevel, supportedLevels || []];
  }
  row[74] = tags;
  return row;
}

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aispg-model-catalog-'));
  const configPath = path.join(tmpDir, 'data', 'models-config.json');

  // 1. parseListModelsResponse
  const sampleRpcPayload = [
    [
      makeProtoModel({
        id: 'gemini-4-neon',
        displayName: 'Gemini Neon',
        richDesc: 'Frontier model',
        defaultLevel: 3,
        supportedLevels: [1, 2, 3, 5],
        tags: [10, 17],
      }),
      // duplicate id should be deduplicated
      makeProtoModel({
        id: 'gemini-4-neon',
        displayName: 'Gemini Neon Dup',
      }),
      makeProtoModel({
        id: 'gemini-4-carbon',
        displayName: 'Gemini Carbon',
        outTok: 32768,
        defaultLevel: 2,
        supportedLevels: [1, 2, 3],
        tags: [10, 17],
      }),
      makeProtoModel({
        id: 'gemini-3.6-flash',
        version: '3.6-flash-07-2026',
        displayName: 'Gemini 3.6 Flash',
        defaultLevel: 2,
        supportedLevels: [4, 1, 2, 3],
        tags: [17],
      }),
      makeProtoModel({
        id: 'gemini-nano-banana-2.1',
        displayName: 'Nano Banana 2.1',
        inTok: 65536,
        outTok: 65536,
        defaultLevel: 2,
        supportedLevels: [4, 2, 3],
        tags: [10, 17, 15],
      }),
      makeProtoModel({
        id: 'gemini-3.8-flash-tts',
        displayName: 'Gemini 3.8 Flash TTS',
        inTok: 8192,
        outTok: 16384,
        tags: [13, 10],
      }),
      makeProtoModel({
        id: 'gemini-4-live',
        displayName: 'Gemini 4 Live',
        methods: ['bidiGenerateContent'],
        tags: [13, 10, 18],
      }),
      makeProtoModel({
        id: 'lyria-4',
        displayName: 'Lyria 4',
        tags: [13, 16],
      }),
      makeProtoModel({
        id: 'antigravity-preview-09-2026',
        displayName: 'Antigravity Agent Preview',
        tags: [19],
      }),
      makeProtoModel({
        id: 'gemini-decision-1',
        displayName: 'Gemini Decision 1',
        methods: ['createDecision'],
        tags: [17],
      }),
    ],
  ];

  const parsed = parseListModelsResponse(sampleRpcPayload);
  assert.strictEqual(parsed.length, 9, 'should parse 9 unique models');
  const byId = new Map(parsed.map((m) => [m.id, m]));
  assert.strictEqual(byId.get('gemini-4-neon').category, 'text');
  assert.strictEqual(byId.get('gemini-4-neon').description, 'Frontier model');
  assert.deepStrictEqual(byId.get('gemini-4-neon').thinking.supportedLevels, ['low', 'medium', 'high', 'xhigh']);
  assert.strictEqual(byId.get('gemini-4-neon').thinking.defaultLevel, 'high');
  assert.strictEqual(byId.get('gemini-nano-banana-2.1').category, 'image');
  assert.strictEqual(byId.get('gemini-nano-banana-2.1').isImageModel, true);
  assert.strictEqual(byId.get('gemini-nano-banana-2.1').antiCensorEligible, false);
  assert.strictEqual(byId.get('gemini-3.8-flash-tts').category, 'audio');
  assert.strictEqual(byId.get('gemini-4-live').category, 'live');
  assert.strictEqual(byId.get('lyria-4').category, 'music');
  assert.strictEqual(byId.get('antigravity-preview-09-2026').category, 'agent');
  assert.strictEqual(byId.get('gemini-decision-1').category, 'other');
  assert.strictEqual(byId.get('gemini-decision-1').supportsGenerateContent, false);
  console.log('PASS: parseListModelsResponse');

  // 2. Store initialization, summary format, persistence, refresh merge
  const store = new ModelCatalogStore({ filePath: configPath });
  const firstStats = store.updateFromUpstream(parsed, { accountId: 'acc_1', authUser: 0 });
  assert.strictEqual(firstStats.fetchedCount, 9);
  assert.strictEqual(firstStats.addedCount, 9);

  // First-ever fetch auto-enables text + image only (4 models: neon, carbon, 3.6-flash, nano-banana-2.1)
  let state = store.getState();
  assert.strictEqual(state.meta.enabledCount, 4);
  assert.strictEqual(
    state.summaryText,
    '(防外审截断-)gemini-4-neon(-low/medium/high/xhigh) / (防外审截断-)gemini-4-carbon(-low/medium/high) / (防外审截断-)gemini-3.6-flash(-minimal/low/medium/high) / gemini-4-neon(-low/medium/high/xhigh) / gemini-4-carbon(-low/medium/high) / gemini-3.6-flash(-minimal/low/medium/high) / gemini-nano-banana-2.1',
  );
  // Expanded count: neon(5*2=10) + carbon(4*2=8) + 3.6-flash(5*2=10) + banana(1) = 29
  assert.strictEqual(state.expandedModels.length, 29);

  // User customizes gemini-3.6-flash to base-only and disables antiCensor on carbon
  store.updateConfig({
    modelConfigs: {
      'gemini-3.6-flash': { thinkingLevels: [] },
      'gemini-4-carbon': { antiCensor: false },
    },
  });

  // Reload from disk and verify persistence
  const reloaded = new ModelCatalogStore({ filePath: configPath });
  assert.strictEqual(reloaded.modelConfigs['gemini-3.6-flash'].thinkingLevels.length, 0);
  assert.strictEqual(reloaded.modelConfigs['gemini-4-carbon'].antiCensor, false);

  // Subsequent refresh adds a NEW model without wiping user selections
  const parsedWithNew = [
    ...parsed,
    parseListModelsResponse([[
      makeProtoModel({
        id: 'gemini-helium',
        displayName: 'Gemini Helium',
        defaultLevel: 3,
        supportedLevels: [4, 1, 2, 3, 5],
      }),
    ]])[0],
  ];
  const secondStats = reloaded.updateFromUpstream(parsedWithNew, { accountId: 'acc_1', authUser: 0 });
  assert.strictEqual(secondStats.addedCount, 1);
  assert.deepStrictEqual(Array.from(reloaded.newModelIds), ['gemini-helium']);
  assert.strictEqual(reloaded.modelConfigs['gemini-helium'].enabled, false, 'new models should stay disabled until user opts in');
  assert.strictEqual(reloaded.modelConfigs['gemini-3.6-flash'].thinkingLevels.length, 0, 'existing user config must persist across refresh');
  assert.strictEqual(reloaded.modelConfigs['gemini-4-carbon'].antiCensor, false, 'existing user config must persist across refresh');
  console.log('PASS: ModelCatalogStore persistence & merge');

  // 3. Direct expandModels & formatModelSummary with custom prefix
  const customExpanded = expandModels(parsed.slice(0, 1), {
    'gemini-4-neon': { enabled: true, includeBase: false, antiCensor: true, thinkingLevels: ['high', 'xhigh'] },
  }, { antiCensorEnabled: true, antiCensorPrefix: 'safe-' });
  assert.deepStrictEqual(
    customExpanded.map((x) => x.id),
    ['safe-gemini-4-neon-high', 'safe-gemini-4-neon-xhigh', 'gemini-4-neon-high', 'gemini-4-neon-xhigh'],
  );
  const customSummary = formatModelSummary(parsed.slice(0, 1), {
    'gemini-4-neon': { enabled: true, includeBase: false, antiCensor: true, thinkingLevels: ['high', 'xhigh'] },
  }, { antiCensorEnabled: true, antiCensorPrefix: 'safe-' });
  assert.strictEqual(customSummary, '(safe-)gemini-4-neon-(high/xhigh) / gemini-4-neon-(high/xhigh)');
  console.log('PASS: custom prefix & expand/summary');

  // 4. Dashboard HTML renders and inline script parses cleanly
  const html = renderDashboardHtml({ apiKey: 'sk-test-key', defaultModel: 'gemini-3.8-flash' });
  assert.ok(!html.includes('DASHBOARD_MODEL_LIST'), 'hardcoded model list must be gone');
  assert.ok(html.includes('03 // 模型列表与模板配置'));
  assert.ok(html.includes('04 // 最近报错日志'));
  assert.ok(html.includes('model-picker-modal'));
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scriptMatches.length >= 1, 'dashboard must contain inline script');
  for (const m of scriptMatches) {
    // Syntax check inline JS without executing it
    new Function(m[1]);
  }
  console.log('PASS: renderDashboardHtml inline JS syntax check');

  // 5. E2E Relay Server HTTP test with mock Google ListModels RPC
  let capturedListReq = null;
  let mockListStatus = 200;
  let callCount = 0;
  const mockGoogle = http.createServer(async (req, res) => {
    callCount += 1;
    const chunks = [];
    for await (const c of req) chunks.push(c);
    capturedListReq = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    };
    if (mockListStatus === 401 && callCount === 1) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'unauthenticated' } }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json+protobuf' });
    res.end(JSON.stringify(sampleRpcPayload));
  });
  await new Promise((r) => mockGoogle.listen(0, '127.0.0.1', r));
  const mockGooglePort = mockGoogle.address().port;

  const srvConfigPath = path.join(tmpDir, 'srv-data', 'models-config.json');
  const srv = createRelayServer({
    port: 0,
    apiKey: 'sk-panel-secret',
    listModelsUrl: `http://127.0.0.1:${mockGooglePort}/$rpc/ListModels`,
    modelsConfigPath: srvConfigPath,
  });
  const info = await srv.listen();
  const base = info.url;
  const authHeaders = { Authorization: 'Bearer sk-panel-secret', 'Content-Type': 'application/json' };

  try {
    // Unauthenticated /api/models -> 401
    let r = await fetch(`${base}/api/models`);
    assert.strictEqual(r.status, 401);

    // Initially empty (no hardcoded models!)
    r = await fetch(`${base}/v1/models`);
    assert.strictEqual(r.status, 200);
    let data = await r.json();
    assert.deepStrictEqual(data.data, [], 'fresh server with no fetched catalog must not return hardcoded models');

    // Add two accounts so fallback works if first hits 401
    srv.relayClient.accountStore.addAccount(
      'SID=dead_sid; __Secure-1PSID=dead_1psid; HSID=dead_hsid; SSID=dead_ssid; SAPISID=dead_sap',
      0,
      null,
      'test',
    );
    srv.relayClient.accountStore.addAccount(
      'SID=good_sid; __Secure-1PSID=good_1psid; HSID=good_hsid; SSID=good_ssid; SAPISID=good_sap; __Secure-1PAPISID=good_1p',
      1,
      null,
      'test',
    );

    // Stub cookie rotation so the test stays fully offline
    srv.relayClient.rotateAccountCookies = async () => null;
    // First call returns 401 -> fallback to second account succeeds!
    mockListStatus = 401;
    // Preview mode must NOT mutate the catalog
    r = await fetch(`${base}/api/models/preview`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.strictEqual(r.status, 200);
    data = await r.json();
    assert.strictEqual(data.ok, true);
    assert.strictEqual(data.fetchedCount, 9);
    assert.deepStrictEqual(data.existingIds, []);
    assert.strictEqual(srv.relayClient.modelCatalog.rawModels.length, 0, 'preview must not add models automatically');

    // User selects only 2 models to add via /api/models/add
    r = await fetch(`${base}/api/models/add`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ modelIds: ['gemini-4-neon', 'gemini-nano-banana-2.1'] }),
    });
    assert.strictEqual(r.status, 200);
    data = await r.json();
    assert.strictEqual(data.ok, true);
    assert.strictEqual(data.addedCount, 2);
    assert.strictEqual(data.rawModels.length, 2);
    assert.ok(data.rawModels.some((m) => m.id === 'gemini-4-neon'));
    assert.ok(data.rawModels.some((m) => m.id === 'gemini-nano-banana-2.1'));
    assert.ok(!data.rawModels.some((m) => m.id === 'gemini-4-carbon'));

    // Removing one model removes only that model
    r = await fetch(`${base}/api/models/remove`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ modelId: 'gemini-nano-banana-2.1' }),
    });
    assert.strictEqual(r.status, 200);
    data = await r.json();
    assert.strictEqual(data.removed, true);
    assert.strictEqual(data.rawModels.length, 1);

    // Refresh (full fetch mode) still works for programmatic callers
    r = await fetch(`${base}/api/models/refresh`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.strictEqual(r.status, 200);
    data = await r.json();
    assert.strictEqual(data.ok, true);
    assert.strictEqual(data.fetchedCount, 9);
    assert.strictEqual(capturedListReq.method, 'POST');
    assert.strictEqual(capturedListReq.body, '[]');
    assert.strictEqual(capturedListReq.headers['content-type'], 'application/json+protobuf');
    assert.strictEqual(capturedListReq.headers['x-user-agent'], 'grpc-web-javascript/0.1');
    assert.ok(String(capturedListReq.headers.authorization || '').startsWith('SAPISIDHASH '));
    assert.ok(String(capturedListReq.headers.cookie || '').includes('SID='));

    // /v1/models serves expanded models dynamically; gemini-4-neon was explicitly added earlier,
    // while newly fetched models from /refresh stay disabled until user opts in.
    r = await fetch(`${base}/v1/models`);
    data = await r.json();
    const ids = data.data.map((m) => m.id);
    assert.ok(ids.includes('防外审截断-gemini-4-neon-xhigh'));
    assert.ok(ids.includes('gemini-4-neon-xhigh'));
    assert.ok(!ids.includes('gemini-nano-banana-2.1'));
    assert.ok(!ids.includes('防外审截断-gemini-nano-banana-2.1'));

    // /v1beta/models carries real metadata from ListModels
    r = await fetch(`${base}/v1beta/models`);
    data = await r.json();
    const neonBeta = data.models.find((m) => m.name === 'models/gemini-4-neon');
    assert.ok(neonBeta);
    assert.strictEqual(neonBeta.displayName, 'Gemini Neon');
    assert.strictEqual(neonBeta.description, 'Frontier model');

    // Update template prefix via /api/models/config and apply to enabled
    // First enable carbon, 3.6-flash, nano-banana-2.1 too (since refresh after selective add preserves new ones disabled)
    r = await fetch(`${base}/api/models/config`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        templates: {
          antiCensorEnabled: true,
          antiCensorPrefix: 'wrap-',
          includeBaseModel: true,
          defaultThinkingLevels: ['low', 'high'],
        },
        applyTemplateTo: 'recommended',
      }),
    });
    assert.strictEqual(r.status, 200);
    data = await r.json();
    assert.ok(data.expandedModels.some((m) => m.id === 'wrap-gemini-4-neon-high'));
    assert.ok(!data.expandedModels.some((m) => m.id === 'wrap-gemini-4-neon-xhigh'));
    assert.strictEqual(srv.relayClient.isAntiCensor('wrap-gemini-4-neon-high'), true);
    assert.strictEqual(srv.relayClient.stripAntiCensor('wrap-gemini-4-neon-high'), 'gemini-4-neon-high');
    // Default prefix remains supported for backward compatibility
    assert.strictEqual(srv.relayClient.isAntiCensor('防外审截断-gemini-4-neon-high'), true);

    // /api/status includes modelsMeta
    r = await fetch(`${base}/api/status`, { headers: authHeaders });
    data = await r.json();
    assert.ok(data.modelsMeta);
    assert.strictEqual(data.modelsMeta.totalFetched, 9);
    assert.strictEqual(data.modelsMeta.enabledCount, 4);
    assert.strictEqual(data.modelsMeta.antiCensorPrefix, 'wrap-');

    console.log('PASS: E2E relay server model catalog APIs');
  } finally {
    await srv.close();
    await new Promise((r) => mockGoogle.close(() => r()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('\nALL MODEL CATALOG TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
