const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildSession } = require('../src/telemetry-data');
const {
  buildAiPayload,
  extractGpsTracks,
  composeEvaluationInput,
  renderSafeMarkdown,
  decomposeElapsedMs
} = require('../src/ai-payload');
const {
  validateLocalEndpoint,
  filterGeminiModels,
  filterGroqModels,
  filterOpenRouterFreeModels,
  createAiService
} = require('../lib/ai-evaluation');
const { createGeoEnricher, classifyOsmSurface } = require('../lib/ai-geo-enrichment');
const {
  normalizeSessionKey,
  createSqliteEvaluationStore,
  createMemoryEvaluationStore,
  registerAiEvaluationStore
} = require('../lib/ai-evaluation-store');

function makeSession(name, date, count, { withGps = true, withPowerSource = false, batteryValues = null } = {}) {
  const cols = [
    'Timestamp_ISO', 'Timestamp_UnixMs', 'Elapsed_Sec', 'Speed_kmh', 'Motor_Watts',
    'Rider_Watts', 'Cadence_RPM', 'Motor_Temp_C', 'Controller_Temp_C', 'Battery_Pct',
    'Battery_Voltage_V', 'Distance_km', 'Assist_Level'
  ];
  if (withGps) cols.push('GPS_Latitude', 'GPS_Longitude');
  if (withPowerSource) cols.push('Motor_Power_Source', 'Motor_Power_Age_ms');
  const baseMs = Date.parse(`${date}T10:00:00Z`);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const battery = batteryValues ? batteryValues[i] : Math.max(10, 100 - Math.floor(i * 40 / Math.max(1, count - 1)));
    const speed = i === Math.floor(count / 2) ? 38.5 : 20 + (i % 8);
    const motor = i === Math.floor(count / 3) ? 620 : 180 + (i % 60);
    const temp = i === Math.floor(count * 0.75) ? 68 : 35 + (i % 10);
    const cells = [
      new Date(baseMs + i * 5000).toISOString(),
      baseMs + i * 5000,
      i * 5,
      speed.toFixed(1),
      motor,
      110,
      74,
      temp,
      32 + (i % 5),
      battery,
      51.2,
      (i * 0.04).toFixed(3),
      (i % 3) + 1
    ];
    if (withGps) cells.push((46.1 + i * 0.0001).toFixed(6), (11.2 + i * 0.0001).toFixed(6));
    if (withPowerSource) cells.push('estimated', 120);
    rows.push(cells.join(','));
  }
  return buildSession({ name, content: `${cols.join(',')}\n${rows.join('\n')}` }, name);
}

function makeMockStorage(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: text => Buffer.from('enc:' + text, 'utf8'),
    decryptString: buf => {
      const s = buf.toString('utf8');
      assert.ok(s.startsWith('enc:'));
      return s.slice(4);
    }
  };
}

function makeSseResponse(chunks, contentType = 'text/event-stream') {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    }
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': contentType } });
}

test('buildAiPayload builds bounded single-session CSV keeping endpoints, extrema and optional GPS', () => {
  const session = makeSession('long-ride.csv', '2026-10-10', 400, { withGps: true, withPowerSource: true });
  const withGps = buildAiPayload({ sessions: [session], mode: 'session', includeGps: true, maxRows: 40, maxBytes: 12000 });
  assert.equal(withGps.scope, 'session');
  assert.equal(withGps.viewMode, 'session');
  assert.equal(withGps.sessionCount, 1);
  assert.equal(withGps.totalSamples, 400);
  assert.equal(withGps.hasGps, true);
  assert.equal(withGps.gpsIncluded, true);
  assert.ok(withGps.byteLength <= 12000);
  assert.match(withGps.csv, /GPS_Latitude,GPS_Longitude,Motor_Power_Source/);
  // First and last timestamps + peak speed/power/temp must survive downsampling.
  assert.ok(withGps.csv.includes(session.first.Timestamp_ISO));
  assert.ok(withGps.csv.includes(session.last.Timestamp_ISO));
  assert.ok(withGps.csv.includes('38.5'));
  assert.ok(withGps.csv.includes('620'));
  assert.ok(withGps.csv.includes('68'));

  const withoutGps = buildAiPayload({ sessions: [session], mode: 'example', includeGps: false, maxRows: 40, maxBytes: 12000 });
  assert.equal(withoutGps.scope, 'session');
  assert.equal(withoutGps.gpsIncluded, false);
  assert.doesNotMatch(withoutGps.csv, /GPS_Latitude/);
  assert.doesNotMatch(withoutGps.csv, /46\.100/);

  const tinyBudget = buildAiPayload({ sessions: [session], mode: 'session', includeGps: true, maxRows: 40, maxBytes: 900 });
  assert.ok(tinyBudget.byteLength <= 900);
});

test('buildAiPayload builds aggregate CSV for all and range modes including single-file aggregate', () => {
  const s1 = makeSession('ride-1.csv', '2026-10-01', 10, { withGps: true });
  const s2 = makeSession('ride-2.csv', '2026-10-02', 4, { withGps: false, batteryValues: [80, 70, 95, 60] });
  const agg = buildAiPayload({ sessions: [s1, s2], mode: 'all', includeGps: true });
  assert.equal(agg.scope, 'aggregate');
  assert.equal(agg.sessionCount, 2);
  assert.equal(agg.includedRows, 2);
  assert.equal(agg.gpsIncluded, true);
  assert.match(agg.csv, /# Aggregate Overview CSV/);
  assert.match(agg.csv, /# Sessions Summary CSV \(2 of 2 sessions\)/);
  assert.match(agg.csv, /ride-1\.csv/);
  assert.match(agg.csv, /ride-2\.csv.*excluded_charge_increase/);

  const rangeSingle = buildAiPayload({ sessions: [s1], mode: 'range', includeGps: false });
  assert.equal(rangeSingle.scope, 'aggregate');
  assert.equal(rangeSingle.gpsIncluded, false);
  assert.doesNotMatch(rangeSingle.csv, /Start_GPS_Lat/);

  const input = composeEvaluationInput({ prompt: 'Evaluate this ride', payload: agg, contextLabel: 'All sessions' });
  assert.match(input, /^Evaluate this ride\n\nContext: All sessions\n\n```csv\n/);
});

test('renderSafeMarkdown escapes raw HTML/XSS while formatting headings, bold, lists and code', () => {
  const md = [
    '### Pacing <script>alert(1)</script>',
    'Good **cadence** and `74 RPM` with <img src=x onerror="evil()">.',
    '',
    '- Keep *assist* steady',
    '- Check **motor temp**',
    '',
    '1. First step',
    '2. Second step',
    '',
    '```',
    '<svg onload=alert(1)>',
    '```'
  ].join('\n');
  const html = renderSafeMarkdown(md);
  assert.doesNotMatch(html, /<(?:script|img|svg)\b/i);
  assert.match(html, /<h4>Pacing &lt;script&gt;alert\(1\)&lt;\/script&gt;<\/h4>/);
  assert.match(html, /<strong>cadence<\/strong>/);
  assert.match(html, /<code>74 RPM<\/code>/);
  assert.match(html, /<ul><li>Keep <em>assist<\/em> steady<\/li><li>Check <strong>motor temp<\/strong><\/li><\/ul>/);
  assert.match(html, /<ol><li>First step<\/li><li>Second step<\/li><\/ol>/);
  assert.match(html, /<pre><code>&lt;svg onload=alert\(1\)&gt;<\/code><\/pre>/);
});

test('validateLocalEndpoint strictly enforces loopback hosts and valid schemes', () => {
  assert.equal(validateLocalEndpoint('http://127.0.0.1:11434/'), 'http://127.0.0.1:11434');
  assert.equal(validateLocalEndpoint('http://localhost:1234/v1/'), 'http://localhost:1234/v1');
  assert.equal(validateLocalEndpoint('http://[::1]:5000/v1'), 'http://[::1]:5000/v1');
  assert.throws(() => validateLocalEndpoint('https://evil.example.com/v1'), /localhost or 127\.0\.0\.1/);
  assert.throws(() => validateLocalEndpoint('http://192.168.1.25:11434'), /localhost or 127\.0\.0\.1/);
  assert.throws(() => validateLocalEndpoint('file:///etc/passwd'), /http or https/);
  assert.throws(() => validateLocalEndpoint('http://user:pass@127.0.0.1:11434'), /embedded credentials/);
});

test('model discovery filters Gemini, Groq and OpenRouter strictly to safe free candidates', () => {
  assert.deepEqual(filterGeminiModels([
    { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
    { name: 'models/imagen-3.0', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] }
  ]), ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite']);

  assert.deepEqual(filterGroqModels([
    { id: 'whisper-large-v3' },
    { id: 'llama-3.3-70b-versatile' },
    { id: 'meta-llama/llama-guard-4-12b' }
  ]), ['llama-3.3-70b-versatile']);

  assert.deepEqual(filterOpenRouterFreeModels([
    { id: 'openai/gpt-4o', pricing: { prompt: '0.000005', completion: '0.000015' } },
    { id: 'meta-llama/llama-3.2-3b-instruct:free', pricing: { prompt: '0', completion: '0' } },
    { id: 'openrouter/free', pricing: { prompt: '0', completion: '0' } },
    { id: 'custom/zero-cost', pricing: { prompt: '0', completion: '0' } }
  ]), ['openrouter/free', 'custom/zero-cost', 'meta-llama/llama-3.2-3b-instruct:free']);
});

test('AI service encrypts keys via safeStorage, never leaks secrets, and supports Gemini/OpenRouter/Ollama/cancellation', async () => {
  let settings = {};
  const readSettings = async () => settings;
  const updateSettings = async values => { settings = { ...settings, ...values }; };

  const unavailableService = createAiService({ readSettings, updateSettings, storage: makeMockStorage(false) });
  await assert.rejects(() => unavailableService.saveKey({ provider: 'gemini', apiKey: 'secret-1' }), /Secure OS credential storage/);

  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    if (url.includes('generativelanguage.googleapis.com') && url.endsWith('/models')) {
      assert.equal(init.headers['x-goog-api-key'], 'gem-secret');
      return new Response(JSON.stringify({
        models: [{ name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] }]
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('gemini-3.8-flash:streamGenerateContent')) {
      return new Response(JSON.stringify({ error: { message: 'Model deprecated' } }), { status: 404 });
    }
    if (url.includes('gemini-4-hydrogen:streamGenerateContent')) {
      return makeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"### Ride Summary\\n"}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"- Good cadence"}]}}]}\n\n'
      ]);
    }
    if (url === 'http://127.0.0.1:11434/api/tags') {
      return new Response(JSON.stringify({ models: [{ name: 'llama3.2:latest' }] }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url === 'http://127.0.0.1:11434/api/chat') {
      return makeSseResponse([
        '{"message":{"content":"Local "},"done":false}\n',
        '{"message":{"content":"evaluation"},"done":true}\n'
      ], 'application/x-ndjson');
    }
    if (url === 'https://api.groq.com/openai/v1/chat/completions') {
      return new Response(JSON.stringify({ error: { message: 'Rate limit exceeded' } }), { status: 429 });
    }
    if (url === 'https://openrouter.ai/api/v1/chat/completions') {
      return new Response('', { status: 401 });
    }
    throw new Error('Unexpected URL: ' + url);
  };

  const service = createAiService({ readSettings, updateSettings, storage: makeMockStorage(true), fetchImpl });
  const initial = await service.getConfig();
  assert.equal(initial.provider, 'gemini');
  assert.equal(initial.configuredKeys.gemini, false);

  const afterSave = await service.saveKey({ provider: 'gemini', apiKey: '  gem-secret  ' });
  assert.equal(afterSave.configuredKeys.gemini, true);
  assert.equal('keys' in afterSave, false);
  assert.ok(settings.ai.keys.gemini && !settings.ai.keys.gemini.includes('gem-secret'));

  const phases = [];
  const gemResult = await service.evaluate({
    provider: 'gemini',
    prompt: 'Analyze ride',
    csvText: 'a,b\n1,2',
    onProgress: p => phases.push(p)
  });
  assert.equal(gemResult.model, 'gemini-4-hydrogen');
  assert.equal(gemResult.text, '### Ride Summary\n- Good cadence');
  assert.ok(phases.some(p => p.phase === 'streaming'));
  assert.equal(phases[phases.length - 1].phase, 'done');

  // Ollama auto-discovers model when none specified and streams NDJSON.
  const ollamaResult = await service.evaluate({
    provider: 'ollama',
    prompt: 'Analyze ride',
    csvText: 'a,b\n1,2'
  });
  assert.equal(ollamaResult.model, 'llama3.2:latest');
  assert.equal(ollamaResult.text, 'Local evaluation');

  // OpenRouter refuses non-free models before network call.
  await service.saveKey({ provider: 'openrouter', apiKey: 'or-key' });
  await assert.rejects(() => service.evaluate({
    provider: 'openrouter',
    model: 'openai/gpt-4o',
    prompt: 'Analyze',
    csvText: 'a\n1'
  }), /restricted to free models/);

  // HTTP 401 and 429 diagnostics map cleanly.
  await assert.rejects(() => service.evaluate({
    provider: 'openrouter',
    model: 'openrouter/free',
    prompt: 'Analyze',
    csvText: 'a\n1'
  }), /rejected the API key/);

  await service.saveKey({ provider: 'groq', apiKey: 'groq-key' });
  await assert.rejects(() => service.evaluate({
    provider: 'groq',
    model: 'llama-3.3-70b-versatile',
    prompt: 'Analyze',
    csvText: 'a\n1'
  }), /rate limit was reached/);

  const afterClear = await service.clearKey({ provider: 'gemini' });
  assert.equal(afterClear.configuredKeys.gemini, false);
});

test('AI service supports cancellation of in-flight evaluation', async () => {
  const settings = { ai: { provider: 'ollama', models: { ollama: 'llama3.2' } } };
  const fetchImpl = (_, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })));
  });
  const service = createAiService({
    readSettings: async () => settings,
    updateSettings: async () => {},
    storage: makeMockStorage(true),
    fetchImpl
  });

  const pending = service.evaluate({ provider: 'ollama', model: 'llama3.2', prompt: 'Analyze', csvText: 'a\n1' });
  setTimeout(() => service.cancel(), 20);
  await assert.rejects(pending, /AI evaluation cancelled\./);
});

test('geo enricher classifies surfaces, computes slope vs assist/cadence cross-analysis, and degrades gracefully offline', async () => {
  assert.equal(classifyOsmSurface({ highway: 'residential' }), 'Asphalt / Paved');
  assert.equal(classifyOsmSurface({ highway: 'track', surface: 'gravel' }), 'Gravel / Compacted');
  assert.equal(classifyOsmSurface({ highway: 'track', tracktype: 'grade4' }), 'Dirt / Trail / Unpaved');

  const steepSession = buildSession({
    name: 'steep-climb.csv',
    content: [
      'Timestamp_ISO,Timestamp_UnixMs,Elapsed_Sec,Speed_kmh,Motor_Watts,Rider_Watts,Cadence_RPM,Motor_Temp_C,Controller_Temp_C,Battery_Pct,Distance_km,Assist_Level,GPS_Latitude,GPS_Longitude',
      '2026-10-10T10:00:00Z,1791626400000,0,12.0,450,90,48,55,40,90,0.00,4,46.10000,13.40000',
      '2026-10-10T10:00:20Z,1791626420000,20,11.5,480,85,46,57,41,89,0.07,4,46.10063,13.40000',
      '2026-10-10T10:00:40Z,1791626440000,40,11.0,490,88,45,59,42,88,0.14,3,46.10126,13.40000',
      '2026-10-10T10:01:00Z,1791626460000,60,26.0,100,120,76,56,40,87,0.28,1,46.10252,13.40000'
    ].join('\n')
  }, 0);

  const tracks = extractGpsTracks([steepSession], { mode: 'session' });
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].points.length, 4);

  const geoFetch = async url => {
    if (url.startsWith('https://api.open-meteo.com/v1/elevation')) {
      return new Response(JSON.stringify({ elevation: [200, 210, 220, 221] }), { status: 200 });
    }
    if (url.startsWith('https://nominatim.openstreetmap.org/reverse')) {
      return new Response(JSON.stringify({ address: { town: 'Cividale del Friuli', state: 'Friuli-Venezia Giulia', country: 'Italy' } }), { status: 200 });
    }
    if (url.startsWith('https://overpass-api.de/api/interpreter')) {
      return new Response(JSON.stringify({
        elements: [
          { type: 'way', tags: { highway: 'tertiary', surface: 'asphalt' }, geometry: [{ lat: 46.1000, lon: 13.4000 }, { lat: 46.1013, lon: 13.4000 }] },
          { type: 'way', tags: { highway: 'track', surface: 'dirt' }, geometry: [{ lat: 46.1013, lon: 13.4000 }, { lat: 46.1026, lon: 13.4000 }] }
        ]
      }), { status: 200 });
    }
    throw new Error('Unexpected geo URL: ' + url);
  };

  const enricher = createGeoEnricher({ fetchImpl: geoFetch, version: '3.0.0' });
  const enriched = await enricher.enrich({ tracks });
  assert.equal(enriched.enriched, true);
  assert.match(enriched.csvAppendix, /# Ride Locations CSV/);
  assert.match(enriched.csvAppendix, /Cividale del Friuli, Friuli-Venezia Giulia, Italy/);
  assert.match(enriched.csvAppendix, /# Route Surface Breakdown CSV/);
  assert.match(enriched.csvAppendix, /"Asphalt \/ Paved"/);
  assert.match(enriched.csvAppendix, /"Dirt \/ Trail \/ Unpaved"/);
  assert.match(enriched.csvAppendix, /# Elevation Profile CSV/);
  assert.match(enriched.csvAppendix, /200,221,21/);
  assert.match(enriched.csvAppendix, /# Slope & Telemetry Cross-Analysis CSV/);
  assert.match(enriched.csvAppendix, /"Steep uphill \(>8%\)"/);
  assert.match(enriched.csvAppendix, /# Steepest Climb Highlight CSV/);

  // Service integrates enrichment when enrichGps is true and emits enriching phase.
  let sentBody = null;
  const serviceFetch = async (url, init = {}) => {
    if (url.startsWith('https://api.open-meteo.com') || url.startsWith('https://nominatim.openstreetmap.org') || url.startsWith('https://overpass-api.de')) {
      return geoFetch(url, init);
    }
    sentBody = JSON.parse(init.body);
    return makeSseResponse(['data: {"candidates":[{"content":{"parts":[{"text":"Climbs analyzed."}]}}]}\n\n']);
  };
  const service = createAiService({
    readSettings: async () => ({ ai: { provider: 'gemini', keys: { gemini: makeMockStorage().encryptString('k').toString('base64') } } }),
    updateSettings: async () => {},
    storage: makeMockStorage(true),
    fetchImpl: serviceFetch
  });
  const phases = [];
  const evalResult = await service.evaluate({
    provider: 'gemini',
    model: 'gemini-3.8-flash',
    prompt: 'Analyze ride',
    csvText: '# Session Summary CSV\nfoo\nbar',
    gpsTracks: tracks,
    enrichGps: true,
    onProgress: p => phases.push(p.phase)
  });
  assert.ok(phases.includes('enriching'));
  assert.ok(sentBody.contents[0].parts[0].text.includes('# Slope & Telemetry Cross-Analysis CSV'));
  assert.ok(evalResult.enrichedCsv.includes('Cividale del Friuli'));

  // Graceful fallback when external geo APIs fail.
  const offlineEnricher = createGeoEnricher({ fetchImpl: async () => new Response('', { status: 503 }) });
  const offlineResult = await offlineEnricher.enrich({ tracks });
  assert.equal(offlineResult.enriched, false);
  assert.equal(offlineResult.csvAppendix, '');
});

test('decomposeElapsedMs splits milliseconds into seconds, minutes, hours, and days cleanly', () => {
  assert.deepEqual(decomposeElapsedMs(-50), {
    ms: 0,
    totalSeconds: 0,
    totalWholeSeconds: 0,
    days: 0,
    hours: 0,
    minutes: 0,
    seconds: 0
  });
  assert.deepEqual(decomposeElapsedMs(12_400), {
    ms: 12_400,
    totalSeconds: 12.4,
    totalWholeSeconds: 12,
    days: 0,
    hours: 0,
    minutes: 0,
    seconds: 12
  });
  assert.deepEqual(decomposeElapsedMs(125_000), {
    ms: 125_000,
    totalSeconds: 125,
    totalWholeSeconds: 125,
    days: 0,
    hours: 0,
    minutes: 2,
    seconds: 5
  });
  assert.deepEqual(decomposeElapsedMs(3_725_000), {
    ms: 3_725_000,
    totalSeconds: 3725,
    totalWholeSeconds: 3725,
    days: 0,
    hours: 1,
    minutes: 2,
    seconds: 5
  });
  assert.deepEqual(decomposeElapsedMs(90_065_000), {
    ms: 90_065_000,
    totalSeconds: 90065,
    totalWholeSeconds: 90065,
    days: 1,
    hours: 1,
    minutes: 1,
    seconds: 5
  });
});

test('SQLite and fake in-memory evaluation stores persist, upsert, validate keys, and wire IPC', async () => {
  assert.equal(normalizeSessionKey('morning-commute.csv'), 'morning-commute.csv');
  assert.equal(normalizeSessionKey('C:\\rides\\nested\\climb.csv'), 'climb.csv');
  assert.equal(normalizeSessionKey('..'), '');
  assert.equal(normalizeSessionKey(''), '');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-eval-store-'));
  const dbPath = path.join(dir, 'ai-evaluations.sqlite');
  let store = createSqliteEvaluationStore({ dbPath });
  try {
    assert.equal(store.getEvaluation('evening-climb.csv'), null);

    const saved = store.saveEvaluation({
      sessionKey: 'evening-climb.csv',
      sessionName: 'evening-climb.csv',
      provider: 'gemini',
      providerLabel: 'Google Gemini (Free tier)',
      model: 'gemini-3.8-flash',
      elapsedMs: 14200,
      responseText: '### Climb\n- Solid effort',
      savedAtMs: 1795000000000
    });
    assert.equal(saved.sessionKey, 'evening-climb.csv');
    assert.equal(saved.model, 'gemini-3.8-flash');

    // Reopen SQLite file to verify persistence on disk and upsert semantics.
    store.close();
    store = createSqliteEvaluationStore({ dbPath });
    const loaded = store.getEvaluation('evening-climb.csv');
    assert.equal(loaded.model, 'gemini-3.8-flash');
    assert.equal(loaded.responseText, '### Climb\n- Solid effort');

    store.saveEvaluation({
      sessionKey: 'evening-climb.csv',
      sessionName: 'evening-climb.csv',
      provider: 'groq',
      providerLabel: 'Groq (Free plan)',
      model: 'llama-3.3-70b-versatile',
      elapsedMs: 4100,
      responseText: '### Climb\n- Updated review',
      savedAtMs: 1795000010000
    });
    const updated = store.getEvaluation('evening-climb.csv');
    assert.equal(updated.model, 'llama-3.3-70b-versatile');
    assert.equal(updated.provider, 'groq');
    assert.equal(updated.responseText, '### Climb\n- Updated review');

    assert.deepEqual(store.deleteEvaluation('evening-climb.csv'), { deleted: true, sessionKey: 'evening-climb.csv' });
    assert.equal(store.getEvaluation('evening-climb.csv'), null);
    assert.deepEqual(store.deleteEvaluation('evening-climb.csv'), { deleted: false, sessionKey: 'evening-climb.csv' });

    assert.throws(() => store.saveEvaluation({ sessionKey: '', model: 'm', responseText: 'ok' }), /valid single session/);
    assert.throws(() => store.saveEvaluation({ sessionKey: 'a.csv', model: '', responseText: 'ok' }), /model information/);
    assert.throws(() => store.saveEvaluation({ sessionKey: 'a.csv', model: 'm', responseText: '' }), /before saving/);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Injectable fake/in-memory DB stub works seamlessly with registerAiEvaluationStore.
  const handlers = {};
  const fakeIpc = { handle: (channel, fn) => { handlers[channel] = fn; } };
  const fakeDb = createMemoryEvaluationStore();
  registerAiEvaluationStore(fakeIpc, { store: fakeDb });

  assert.equal(await handlers['ai-get-evaluation'](null, 'ride.csv'), null);
  await handlers['ai-save-evaluation'](null, {
    sessionKey: 'ride.csv',
    sessionName: 'ride.csv',
    provider: 'ollama',
    model: 'gemma3:4b',
    responseText: 'Great cadence'
  });
  const fromFake = await handlers['ai-get-evaluation'](null, 'ride.csv');
  assert.equal(fromFake.model, 'gemma3:4b');
  assert.equal(fromFake.responseText, 'Great cadence');
  assert.deepEqual(await handlers['ai-delete-evaluation'](null, 'ride.csv'), { deleted: true, sessionKey: 'ride.csv' });
  assert.equal(await handlers['ai-get-evaluation'](null, 'ride.csv'), null);
});

test('buildAiPayload includes 31-column extended hardware metrics while excluding -1.0 Wh sentinels and preserving legacy CSVs', () => {
  const extSession = buildSession({
    name: 'ext-ride.csv',
    content: [
      'Timestamp_ISO,Timestamp_UnixMs,Elapsed_Sec,Speed_kmh,Speed_mph,Motor_Watts,Rider_Watts,Cadence_RPM,Motor_Temp_C,Controller_Temp_C,Battery_Pct,Battery_Voltage_V,Battery_Current_A,Efficiency_Wh_km,Range_Est_km,Distance_km,Assist_Level,Light_On,GPS_Latitude,GPS_Longitude,Motor_Power_Source,Motor_Power_Age_ms,Extended_Source,Extended_Age_ms,OSF_Riding_Mode,OSF_Flags,PWM_Duty_Pct,Motor_ERPS,Pedal_Torque_Delta,Controller_Wh_Session,Controller_Wh_Total',
      '2026-12-01T10:00:00Z,1796119200000,0,22.0,13.7,250,120,76,40,35,90,48.6,5.1,11.3,45.0,0.000,2,1,46.1000,11.2000,controller_electrical,120,controller_hardware,120,4,16,64,410,185,-1.0,-1.0',
      '2026-12-01T10:00:10Z,1796119210000,10,25.0,15.5,310,135,80,41,36,89,48.3,6.4,12.4,44.5,0.065,2,1,46.1005,11.2005,controller_electrical,90,controller_hardware,90,4,16,74,450,210,8.4,1420.5'
    ].join('\n')
  }, 0);

  const single = buildAiPayload({ sessions: [extSession], mode: 'session', includeGps: true });
  assert.match(single.csv, /OSF_Mode,Avg_PWM_Duty_Pct,Peak_PWM_Duty_Pct,Avg_Motor_ERPS,Avg_Torque_Delta,Controller_Wh_Session,Extended_Source/);
  assert.match(single.csv, /eMTB Assist:100%,69,74,430,198,8\.4,controller_hardware/);
  assert.match(single.csv, /OSF_Riding_Mode,PWM_Duty_Pct,Motor_ERPS,Pedal_Torque_Delta,Controller_Wh_Session,Controller_Wh_Total,Extended_Source/);
  assert.doesNotMatch(single.csv, /,-1(?:\.0)?,/);

  const agg = buildAiPayload({ sessions: [extSession], mode: 'all', includeGps: false });
  assert.match(agg.csv, /OSF_Mode,Avg_PWM_Duty_Pct,Avg_Motor_ERPS,Avg_Torque_Delta,Controller_Wh_Session,Extended_Source/);
  assert.match(agg.csv, /eMTB Assist:100%,69,430,198,8\.4,controller_hardware/);

  const legacy = makeSession('legacy-only.csv', '2026-12-01', 4, { withGps: true, withPowerSource: true });
  const legacyPayload = buildAiPayload({ sessions: [legacy], mode: 'session', includeGps: true });
  assert.doesNotMatch(legacyPayload.csv, /Extended_Source|OSF_Mode|PWM_Duty_Pct/);
});
