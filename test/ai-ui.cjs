// Hidden-window Electron UI test for AI riding evaluation across all view modes.
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const { registerExampleTelemetry } = require('../lib/example-telemetry');
const { registerAiEvaluation } = require('../lib/ai-evaluation');
const { createMemoryEvaluationStore, registerAiEvaluationStore } = require('../lib/ai-evaluation-store');

const root = path.join(__dirname, '..');
const profile = path.join(root, 'release', 'qa', 'ai-profile');
const settingsFile = path.join(profile, 'settings.json');
app.setPath('userData', profile);

setTimeout(() => { console.error('AI UI test timed out'); app.exit(1); }, 45000).unref();

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function readSettings() {
  try { return JSON.parse(await fs.readFile(settingsFile, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}
let settingsQueue = Promise.resolve();
function updateSettings(values) {
  const next = settingsQueue.then(async () => {
    const temp = settingsFile + '.pending';
    await fs.writeFile(temp, JSON.stringify({ ...await readSettings(), ...values }));
    await fs.rename(temp, settingsFile);
  });
  settingsQueue = next.catch(() => {});
  return next;
}
const expectedErrors = new Set(['AI evaluation cancelled.']);
const originalError = console.error;
console.error = (...args) => {
  if (typeof args[0] === 'string' && args[0].startsWith('Error occurred in handler for ') && expectedErrors.has(args[1]?.message)) return;
  originalError(...args);
};

let aiMode = 'success';
const aiRequests = [];
const mockStorage = {
  isEncryptionAvailable: () => true,
  encryptString: text => Buffer.from('mockenc:' + text, 'utf8'),
  decryptString: buf => buf.toString('utf8').replace(/^mockenc:/, '')
};

const mockFetch = async (url, init = {}) => {
  aiRequests.push({ url, body: init.body ? JSON.parse(init.body) : null, headers: init.headers });
  if (url.startsWith('https://api.open-meteo.com/v1/elevation')) {
    const count = new URL(url).searchParams.get('latitude').split(',').length;
    return new Response(JSON.stringify({ elevation: Array.from({ length: count }, (_, i) => 120 + i * 25) }), { status: 200 });
  }
  if (url.startsWith('https://nominatim.openstreetmap.org/reverse')) {
    return new Response(JSON.stringify({ address: { town: 'Cividale del Friuli', state: 'Friuli-Venezia Giulia', country: 'Italy' } }), { status: 200 });
  }
  if (url.startsWith('https://overpass-api.de/api/interpreter')) {
    return new Response(JSON.stringify({
      elements: [{ type: 'way', tags: { highway: 'secondary', surface: 'asphalt' }, geometry: [{ lat: 45.899, lon: 13.309 }, { lat: 45.930, lon: 13.340 }] }]
    }), { status: 200 });
  }
  if (url.includes('/models') && init.method !== 'POST') {
    return new Response(JSON.stringify({
      models: [
        { name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] }
      ]
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (aiMode === 'hang') {
    return new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })));
    });
  }
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      controller.enqueue(encoder.encode('data: {"candidates":[{"content":{"parts":[{"text":"### Riding Analysis <script>alert(1)</script>\\n"}]}}]}\n\n'));
      await delay(140);
      controller.enqueue(encoder.encode('data: {"candidates":[{"content":{"parts":[{"text":"- Smooth **cadence** at `75 RPM`\\n- Keep motor temperature below peak.\\n\\n### Pacing\\n- Line 1\\n- Line 2\\n- Line 3\\n- Line 4\\n- Line 5\\n- Line 6\\n- Line 7\\n- Line 8"}]}}]}\n\n'));
      controller.close();
    }
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
};

registerExampleTelemetry(ipcMain, { root, readSettings, updateSettings });
registerAiEvaluation(ipcMain, { readSettings, updateSettings, storage: mockStorage, fetchImpl: mockFetch });
const fakeEvaluationDb = createMemoryEvaluationStore();
registerAiEvaluationStore(ipcMain, { store: fakeEvaluationDb });
ipcMain.handle('localization', () => ({ locale: 'en', dictionary: require('../src/locales/en.json'), english: require('../src/locales/en.json') }));
ipcMain.handle('app-info', () => ({ version: require('../package.json').version }));
ipcMain.handle('get-saved-folder', async () => (await readSettings()).telemetryFolder || null);
ipcMain.handle('get-theme', async () => (await readSettings()).theme || 'dark');
ipcMain.handle('save-theme', (_, theme) => updateSettings({ theme }));
ipcMain.handle('sync-config', async () => ({ ...await readSettings(), supported: false }));
ipcMain.handle('read-telemetry-folder', () => ({
  files: [
    {
      name: 'morning-commute.csv',
      content: 'Timestamp_ISO,Timestamp_UnixMs,Elapsed_Sec,Speed_kmh,Motor_Watts,Rider_Watts,Cadence_RPM,Motor_Temp_C,Controller_Temp_C,Battery_Pct,Battery_Voltage_V,Distance_km,Assist_Level,GPS_Latitude,GPS_Longitude\n' +
        '2026-10-05T08:00:00Z,1791187200000,0,18.2,150,95,72,34,29,95,52.8,0.0,1,45.899,13.309\n' +
        '2026-10-05T08:10:00Z,1791187800000,600,24.4,240,120,76,41,34,88,52.1,3.6,2,45.910,13.320'
    },
    {
      name: 'evening-climb.csv',
      content: 'Timestamp_ISO,Timestamp_UnixMs,Elapsed_Sec,Speed_kmh,Motor_Watts,Rider_Watts,Cadence_RPM,Motor_Temp_C,Controller_Temp_C,Battery_Pct,Battery_Voltage_V,Distance_km,Assist_Level,GPS_Latitude,GPS_Longitude\n' +
        '2026-10-06T18:00:00Z,1791309600000,0,14.5,320,140,68,42,35,85,51.6,0.0,2,45.915,13.325\n' +
        '2026-10-06T18:15:00Z,1791310500000,900,19.8,480,175,74,56,43,69,49.9,4.9,3,45.930,13.340'
    }
  ]
}));
ipcMain.handle('choose-folder', () => null);

app.whenReady().then(async () => {
  await fs.rm(profile, { recursive: true, force: true });
  await fs.mkdir(profile, { recursive: true });
  await fs.writeFile(settingsFile, JSON.stringify({ theme: 'dark', telemetryFolder: 'C:\\Fixture rides' }));

  const win = new BrowserWindow({
    show: false,
    width: 1440,
    height: 1060,
    webPreferences: { preload: path.join(root, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
  });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['https://*/*'] }, (_, callback) => callback({ cancel: true }));
  const errors = [];
  win.webContents.on('console-message', details => {
    if (details.level === 'error') errors.push(details.message);
  });

  const run = code => win.webContents.executeJavaScript(code);
  const until = async code => {
    for (let i = 0; i < 120; i++) {
      if (await run(code)) return;
      await delay(30);
    }
    throw new Error('Timed out waiting for: ' + code);
  };

  try {
    await win.loadFile(path.join(root, 'src', 'index_en.html'));
    await win.webContents.insertCSS('* { transition: none !important; animation: none !important; }');
    await until("document.querySelectorAll('#metrics .metric').length === 5");

    // 1. All sessions mode: trigger button visible and uses aggregate prompt.
    assert.equal(await run("document.querySelector('#aiEvaluateBtn').textContent.trim()"), '✦ Evaluate my riding with AI');
    assert.equal(await run("document.querySelector('#aiEvaluateBtn').disabled"), false);
    await run("document.querySelector('#aiEvaluateBtn').click()");
    await until("!document.querySelector('#aiModal').classList.contains('hidden')");
    assert.equal(await run("document.body.classList.contains('ai-modal-open')"), true);
    assert.equal(await run("document.querySelector('.shell').inert"), true);
    assert.match(await run("document.querySelector('#aiContextBadge').textContent"), /All sessions · Aggregate view · 2 sessions/);
    assert.match(await run("document.querySelector('#aiPromptPreview').textContent"), /Analyze these riding sessions/);
    assert.match(await run("document.querySelector('#aiPromptPreview').textContent"), /morning-commute\.csv/);

    // Test Escape closes modal and restores focus to #aiEvaluateBtn.
    await run("document.querySelector('#aiModal').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    await until("document.querySelector('#aiModal').classList.contains('hidden')");
    assert.equal(await run("document.body.classList.contains('ai-modal-open')"), false);
    assert.equal(await run("document.querySelector('.shell').inert"), false);
    assert.equal(await run("document.activeElement.id"), 'aiEvaluateBtn');

    // 2. Date range mode: uses aggregate prompt for filtered dates.
    await run("document.querySelector('#filterMode').value = 'range'; document.querySelector('#filterMode').dispatchEvent(new Event('change')); document.querySelector('#dateFrom').value = '2026-10-06'; document.querySelector('#dateTo').value = '2026-10-06'; document.querySelector('#applyFilter').click()");
    await run("document.querySelector('#aiEvaluateBtn').click()");
    await until("!document.querySelector('#aiModal').classList.contains('hidden')");
    assert.match(await run("document.querySelector('#aiContextBadge').textContent"), /Date range · Aggregate view · 1 session/);
    assert.match(await run("document.querySelector('#aiPromptPreview').textContent"), /Analyze these riding sessions/);
    assert.match(await run("document.querySelector('#aiPromptPreview').textContent"), /evening-climb\.csv/);
    await run("document.querySelector('#aiModalClose').click()");

    // 3. Single session mode: uses single-session prompt and GPS toggle.
    await run("document.querySelector('#filterMode').value = 'session'; document.querySelector('#filterMode').dispatchEvent(new Event('change'))");
    await run("document.querySelector('#aiEvaluateBtn').click()");
    await until("!document.querySelector('#aiModal').classList.contains('hidden')");
    assert.match(await run("document.querySelector('#aiContextBadge').textContent"), /Single session · 1 session/);
    assert.match(await run("document.querySelector('#aiPromptPreview').textContent"), /Analyze this single ride session/);
    assert.match(await run("document.querySelector('#aiPromptPreview').textContent"), /GPS_Latitude,GPS_Longitude/);

    // Toggle GPS off and verify coordinates are stripped from preview and enrich toggle disables.
    assert.equal(await run("document.querySelector('#aiEnrichGps').disabled"), false);
    await run("document.querySelector('#aiIncludeGps').click()");
    assert.doesNotMatch(await run("document.querySelector('#aiPromptPreview').textContent"), /GPS_Latitude/);
    assert.equal(await run("document.querySelector('#aiEnrichGps').disabled"), true);
    await run("document.querySelector('#aiIncludeGps').click()");
    assert.match(await run("document.querySelector('#aiPromptPreview').textContent"), /GPS_Latitude,GPS_Longitude/);
    assert.equal(await run("document.querySelector('#aiEnrichGps').disabled"), false);

    // 4. Save encrypted API key (accordion auto-collapses and hides input/save), verify all discovered models stay visible, and run evaluation.
    assert.equal(await run("document.querySelector('#aiKeyRow').dataset.configured"), 'false');
    assert.equal(await run("document.querySelector('#aiKeyRow').dataset.expanded"), 'true');
    assert.equal(await run("document.querySelector('#aiApiKey').classList.contains('hidden')"), false);
    assert.equal(await run("document.querySelector('#aiSaveKey').classList.contains('hidden')"), false);
    assert.equal(await run("document.querySelector('#aiClearKey').classList.contains('hidden')"), true);
    await run("document.querySelector('#aiApiKey').value = 'free-gemini-key-test'; document.querySelector('#aiSaveKey').click()");
    await until("document.querySelector('#aiKeyStatus').textContent === 'Saved encrypted' && document.querySelector('#aiModelsHint').textContent.includes('3 models available')");
    assert.equal(await run("document.querySelector('#aiApiKey').value"), '');
    assert.equal(await run("document.querySelector('#aiKeyRow').dataset.configured"), 'true');
    assert.equal(await run("document.querySelector('#aiKeyRow').dataset.expanded"), 'false');
    assert.equal(await run("document.querySelector('#aiKeyDrawer').inert"), true);
    assert.equal(await run("document.querySelector('#aiApiKey').classList.contains('hidden')"), true);
    assert.equal(await run("document.querySelector('#aiSaveKey').classList.contains('hidden')"), true);
    assert.equal(await run("document.querySelector('#aiClearKey').classList.contains('hidden')"), false);
    assert.equal(await run("document.querySelector('#aiKeySummary').textContent"), 'Encrypted API key saved on this device');
    await run("document.querySelector('#aiRefreshModels').click()");
    await until("document.querySelector('#aiModelsHint').textContent.includes('3 models available')");
    assert.deepEqual(
      await run("Array.from(document.querySelectorAll('#aiModelSelect option')).map(opt => opt.value)"),
      ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite', '__custom__']
    );
    await run("document.querySelector('#aiModelSelect').value = 'gemini-3.5-flash-lite'; document.querySelector('#aiModelSelect').dispatchEvent(new Event('change'))");
    assert.equal(await run("document.querySelector('#aiModelSelect').value"), 'gemini-3.5-flash-lite');
    assert.deepEqual(
      await run("Array.from(document.querySelectorAll('#aiModelSelect option')).map(opt => opt.value)"),
      ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite', '__custom__']
    );
    await run("document.querySelector('#aiModelSelect').value = '__custom__'; document.querySelector('#aiModelSelect').dispatchEvent(new Event('change'))");
    assert.equal(await run("document.querySelector('#aiModel').classList.contains('hidden')"), false);
    await run("document.querySelector('#aiModelSelect').value = 'gemini-4-hydrogen'; document.querySelector('#aiModelSelect').dispatchEvent(new Event('change'))");
    assert.equal(await run("document.querySelector('#aiModel').classList.contains('hidden')"), true);

    await run("document.querySelector('#aiStartBtn').click()");
    await until("!document.querySelector('#aiProgressBox').classList.contains('hidden')");
    await until("!document.querySelector('#aiResultBox').classList.contains('hidden') && document.querySelector('#aiProgressBox').classList.contains('hidden')");
    assert.equal(await run("document.querySelectorAll('#aiResultContent script').length"), 0, 'XSS script tag must never be rendered');
    assert.match(await run("document.querySelector('#aiResultContent h4').textContent"), /Riding Analysis <script>alert\(1\)<\/script>/);
    assert.match(await run("document.querySelector('#aiResultContent strong').textContent"), /cadence/);
    assert.match(await run("document.querySelector('#aiPromptPreview').textContent"), /# Elevation Profile CSV/);
    assert.match(await run("document.querySelector('#aiPromptPreview').textContent"), /Cividale del Friuli/);

    // Verify single-session Save floppy button, fake DB persistence, toast fade-in/out, and View Saved button & modal.
    assert.equal(await run("document.querySelector('#aiSaveResultBtn').classList.contains('hidden')"), false);
    assert.equal(await run("document.querySelector('#aiViewSavedBtn').classList.contains('hidden')"), true);
    await run("document.querySelector('#aiSaveResultBtn').click()");
    await until("document.querySelector('#aiToast').classList.contains('visible')");
    assert.equal(await run("document.querySelector('#aiToast').textContent"), 'AI evaluation saved locally.');
    const savedRecord = fakeEvaluationDb.getEvaluation('evening-climb.csv');
    assert.ok(savedRecord, 'Evaluation should be persisted in injected DB stub keyed by session CSV name');
    assert.equal(savedRecord.model, 'gemini-4-hydrogen');
    assert.match(savedRecord.responseText, /Riding Analysis/);
    await until("!document.querySelector('#aiViewSavedBtn').classList.contains('hidden')");
    await until("document.querySelector('#aiToast').classList.contains('hidden')");

    // Verify API key accordion never shrinks/clips when a long evaluation result is visible.
    await run("document.querySelector('#aiKeyBar').click()");
    await delay(50);
    const keyHeights = await run(`(() => {
      const row = document.querySelector('#aiKeyRow');
      const bar = document.querySelector('#aiKeyBar');
      const clear = document.querySelector('#aiClearKey');
      return {
        rowClient: row.getBoundingClientRect().height,
        rowScroll: row.scrollHeight,
        barClient: bar.getBoundingClientRect().height,
        barScroll: bar.scrollHeight,
        clearHeight: clear.getBoundingClientRect().height
      };
    })()`);
    assert.ok(keyHeights.rowClient >= keyHeights.rowScroll - 1, `Key accordion clipped: ${JSON.stringify(keyHeights)}`);
    assert.ok(keyHeights.barClient >= keyHeights.barScroll - 1, `Key bar clipped: ${JSON.stringify(keyHeights)}`);
    assert.ok(keyHeights.clearHeight >= 30, `Clear button clipped: ${JSON.stringify(keyHeights)}`);
    await run("document.querySelector('#aiKeyBar').click()");

    await fs.mkdir(path.join(root, 'release', 'qa'), { recursive: true });
    await win.webContents.capturePage();
    await delay(150);
    await fs.writeFile(path.join(root, 'release', 'qa', 'ai-evaluation-dark.png'), (await win.webContents.capturePage()).toPNG());
    await run("document.querySelector('#aiModalClose').click()");
    await run("document.querySelector('#themeLight').click()");
    await until("document.documentElement.dataset.theme === 'light'");
    await run("document.querySelector('#aiEvaluateBtn').click()");
    await until("!document.querySelector('#aiModal').classList.contains('hidden')");
    await win.webContents.capturePage();
    await delay(150);
    await fs.writeFile(path.join(root, 'release', 'qa', 'ai-evaluation-light.png'), (await win.webContents.capturePage()).toPNG());
    await run("document.querySelector('#aiModalClose').click()");
    await run("document.querySelector('#themeDark').click()");

    // Switching to another session erases cached AI result, error, and previous/enriched prompt CSV,
    // and hides #aiViewSavedBtn for unsaved sessions until switching back to evening-climb.csv.
    await run(`(() => {
      const sel = document.querySelector('#sessionSelect');
      const next = Array.from(sel.options).find(opt => opt.value !== sel.value);
      sel.value = next.value;
      sel.dispatchEvent(new Event('change'));
    })()`);
    await until("document.querySelector('#aiViewSavedBtn').classList.contains('hidden')");
    await run(`(() => {
      const sel = document.querySelector('#sessionSelect');
      const orig = Array.from(sel.options).find(opt => opt.textContent.includes('evening-climb.csv'));
      sel.value = orig.value;
      sel.dispatchEvent(new Event('change'));
    })()`);
    await until("!document.querySelector('#aiViewSavedBtn').classList.contains('hidden')");
    await run("document.querySelector('#aiViewSavedBtn').click()");
    await until("!document.querySelector('#aiSavedModal').classList.contains('hidden')");
    assert.equal(await run("document.querySelector('#aiSavedContextBadge').textContent"), 'evening-climb.csv');
    assert.equal(await run("document.querySelector('#aiSavedModel').textContent"), 'gemini-4-hydrogen');
    assert.equal(await run("document.querySelectorAll('#aiSavedContent script').length"), 0);
    assert.match(await run("document.querySelector('#aiSavedContent h4').textContent"), /Riding Analysis/);
    await run("document.querySelector('#aiSavedModalClose').click()");
    await until("document.querySelector('#aiSavedModal').classList.contains('hidden')");
    await run("document.querySelector('#aiViewSavedBtn').click()");
    await until("!document.querySelector('#aiSavedModal').classList.contains('hidden')");
    await run("document.querySelector('#aiSavedDeleteBtn').click()");
    await until("document.querySelector('#aiSavedModal').classList.contains('hidden')");
    await until("document.querySelector('#aiToast').classList.contains('visible')");
    assert.equal(await run("document.querySelector('#aiToast').textContent"), 'Saved AI evaluation deleted.');
    assert.equal(await run("document.querySelector('#aiViewSavedBtn').classList.contains('hidden')"), true);
    assert.equal(fakeEvaluationDb.getEvaluation('evening-climb.csv'), null);
    await run(`(() => {
      const sel = document.querySelector('#sessionSelect');
      const next = Array.from(sel.options).find(opt => opt.value !== sel.value);
      sel.value = next.value;
      sel.dispatchEvent(new Event('change'));
    })()`);
    await until("document.querySelector('#aiViewSavedBtn').classList.contains('hidden')");
    await run("document.querySelector('#aiEvaluateBtn').click()");
    await until("!document.querySelector('#aiModal').classList.contains('hidden')");
    assert.equal(await run("document.querySelector('#aiSaveResultBtn').classList.contains('hidden')"), true);
    assert.equal(await run("document.querySelector('#aiResultBox').classList.contains('hidden')"), true);
    assert.equal(await run("document.querySelector('#aiResultContent').innerHTML"), '');
    assert.equal(await run("document.querySelector('#aiResultMeta').textContent"), '');
    assert.doesNotMatch(await run("document.querySelector('#aiPromptPreview').textContent"), /Cividale del Friuli/);
    assert.doesNotMatch(await run("document.querySelector('#aiPromptPreview').textContent"), /evening-climb\.csv/);
    assert.match(await run("document.querySelector('#aiPromptPreview').textContent"), /morning-commute\.csv/);

    // 5. Cancellation while in-flight, live progress capture, and elapsed time splitting (min, h, d).
    aiMode = 'hang';
    await run("window.__origDateNow = Date.now; window.__frozenBase = window.__origDateNow(); window.__elapsedOffsetMs = 0; Date.now = () => window.__frozenBase + window.__elapsedOffsetMs; true;");
    try {
      await run("document.querySelector('#aiStartBtn').click()");
      await until("!document.querySelector('#aiCancelBtn').classList.contains('hidden')");
      await win.webContents.capturePage();
      await delay(120);
      await fs.writeFile(path.join(root, 'release', 'qa', 'ai-evaluation-progress-dark.png'), (await win.webContents.capturePage()).toPNG());
      await run("window.__elapsedOffsetMs = 65200;");
      await until("document.querySelector('#aiElapsed').textContent === '1 min 5 s'");
      await run("window.__elapsedOffsetMs = 3725200;");
      await until("document.querySelector('#aiElapsed').textContent === '1 h 2 min 5 s'");
      await run("window.__elapsedOffsetMs = 90065200;");
      await until("document.querySelector('#aiElapsed').textContent === '1 d 1 h 1 min 5 s'");
    } finally {
      await run("if (window.__origDateNow) { Date.now = window.__origDateNow; delete window.__origDateNow; delete window.__frozenBase; delete window.__elapsedOffsetMs; }");
    }
    await run("document.querySelector('#aiCancelBtn').click()");
    await until("!document.querySelector('#aiErrorBox').classList.contains('hidden')");
    assert.match(await run("document.querySelector('#aiErrorBox').textContent"), /AI evaluation cancelled\./);
    await run("document.querySelector('#aiModalClose').click()");

    // 6. Example telemetry mode: clears previous session error and works with single-session prompt.
    aiMode = 'success';
    await run("setExampleEnabled(true)");
    await until("exampleEnabled && document.querySelector('#filterMode').value === 'example'");
    await run("document.querySelector('#aiEvaluateBtn').click()");
    await until("!document.querySelector('#aiModal').classList.contains('hidden')");
    assert.equal(await run("document.querySelector('#aiErrorBox').classList.contains('hidden')"), true);
    assert.match(await run("document.querySelector('#aiContextBadge').textContent"), /Example telemetry · Single session · 1 session/);
    assert.match(await run("document.querySelector('#aiPromptPreview').textContent"), /Analyze this single ride session/);
    assert.equal(await run("document.querySelector('#aiProvider').value"), 'gemini');
    assert.equal(await run("document.querySelector('#aiKeyStatus').textContent"), 'Saved encrypted');
    assert.equal(await run("document.querySelector('#aiKeyRow').dataset.expanded"), 'false');

    // Expand accordion and clear key, which restores input/save and keeps accordion open.
    await run("document.querySelector('#aiKeyBar').click()");
    assert.equal(await run("document.querySelector('#aiKeyRow').dataset.expanded"), 'true');
    assert.equal(await run("document.querySelector('#aiKeyDrawer').inert"), false);
    assert.equal(await run("document.querySelector('#aiApiKey').classList.contains('hidden')"), true);
    assert.equal(await run("document.querySelector('#aiSaveKey').classList.contains('hidden')"), true);
    assert.equal(await run("document.querySelector('#aiClearKey').classList.contains('hidden')"), false);
    await run("document.querySelector('#aiClearKey').click()");
    await until("document.querySelector('#aiKeyStatus').textContent === 'Not configured'");
    assert.equal(await run("document.querySelector('#aiKeyRow').dataset.configured"), 'false');
    assert.equal(await run("document.querySelector('#aiKeyRow').dataset.expanded"), 'true');
    assert.equal(await run("document.querySelector('#aiApiKey').classList.contains('hidden')"), false);
    assert.equal(await run("document.querySelector('#aiSaveKey').classList.contains('hidden')"), false);
    assert.equal(await run("document.querySelector('#aiClearKey').classList.contains('hidden')"), true);
    await run("document.querySelector('#aiModalClose').click()");

    // 7. Aggregate mode (`all`): hides View Saved button and omits Save floppy button even after evaluation completes.
    await run("setExampleEnabled(false)");
    await until("!exampleEnabled");
    await run("document.querySelector('#filterMode').value = 'all'; document.querySelector('#filterMode').dispatchEvent(new Event('change'))");
    await until("document.querySelector('#filterMode').value === 'all'");
    assert.equal(await run("document.querySelector('#aiViewSavedBtn').classList.contains('hidden')"), true);
    await run("document.querySelector('#aiEvaluateBtn').click()");
    await until("!document.querySelector('#aiModal').classList.contains('hidden')");
    await run("document.querySelector('#aiApiKey').value = 'free-gemini-key-test'; document.querySelector('#aiSaveKey').click()");
    await until("document.querySelector('#aiKeyStatus').textContent === 'Saved encrypted'");
    await run("document.querySelector('#aiStartBtn').click()");
    await until("!document.querySelector('#aiResultBox').classList.contains('hidden') && document.querySelector('#aiProgressBox').classList.contains('hidden')");
    assert.equal(await run("document.querySelector('#aiSaveResultBtn').classList.contains('hidden')"), true);
    await run("document.querySelector('#aiModalClose').click()");

    assert.deepEqual(errors, []);
    console.error = originalError;
    console.log('AI UI passed: all/range/session/example modes, outer dimming, focus restore, key encryption, model discovery, progress feedback, safe Markdown, cancellation, light/dark themes.');
    app.exit(0);
  } catch (error) {
    console.error = originalError;
    console.error(error);
    app.exit(1);
  }
});
