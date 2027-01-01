// Hidden-window UI integration smoke test. Uses isolated settings and a simulated phone; no user files.
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.join(__dirname, '..');
const { HEADER } = require('../lib/sync-engine');
const { createMemoryEvaluationStore, registerAiEvaluationStore } = require('../lib/ai-evaluation-store');
registerAiEvaluationStore(ipcMain, { store: createMemoryEvaluationStore() });
ipcMain.handle('get-example-enabled', () => false);
ipcMain.handle('localization', () => ({ locale: 'en', dictionary: require('../src/locales/en.json'), english: require('../src/locales/en.json') }));
ipcMain.handle('app-info', () => ({ version: require('../package.json').version }));
app.setPath('userData', path.join(root, 'release', 'qa', 'smoke-profile'));
setTimeout(() => { console.error('UI smoke timed out'); app.exit(1); }, 60000).unref();
let config = { supported: true, telemetryFolder: 'C:\\Telemetry test folder', autoSync: false };
ipcMain.handle('sync-config', () => config);
ipcMain.handle('get-saved-folder', () => config.telemetryFolder);
ipcMain.handle('get-theme', () => 'dark');
ipcMain.handle('save-theme', () => {});
let folderFiles = [];
ipcMain.handle('read-telemetry-folder', () => ({ files: folderFiles }));
ipcMain.handle('save-folder', () => {});
ipcMain.handle('sync-devices', () => [{ id: 'test', name: 'Test Android phone' }]);
ipcMain.handle('sync-auto', (_, value) => { config.autoSync = value; });
ipcMain.handle('sync-cancel', () => {});
ipcMain.handle('sync-start', async event => {
  event.sender.send('sync-progress', { phase: 'copying', message: 'Copying 2 of 5: telemetry_session_example.csv', bytes: 400000, totalBytes: 1000000 });
  await new Promise(resolve => setTimeout(resolve, 1600));
  return { added: 5, present: 3, pending: 0, errors: [], conflicts: [], cancelled: false, retainedBytes: 0 };
});
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1440, height: 1060,
    webPreferences: { preload: path.join(root, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  const errors = [];
  win.webContents.on('console-message', details => { if (details.level === 'error') errors.push(details.message); });
  try {
    await win.loadFile(path.join(root, 'src', 'index_en.html'));
    await new Promise(resolve => setTimeout(resolve, 450));
    assert.equal(await win.webContents.executeJavaScript("document.documentElement.dataset.theme"), 'dark');
    assert.equal(await win.webContents.executeJavaScript("document.querySelector('#themeDark').classList.contains('active')"), true);
    await win.webContents.executeJavaScript("document.querySelector('#themeLight').click()");
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(await win.webContents.executeJavaScript("document.documentElement.dataset.theme"), 'light');
    assert.equal(await win.webContents.executeJavaScript("document.querySelector('#themeLight').classList.contains('active')"), true);
    assert.equal(await win.webContents.executeJavaScript("getComputedStyle(document.body).color"), 'rgb(17, 24, 39)');
    await win.webContents.executeJavaScript("document.querySelector('#themeDark').click()");
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(await win.webContents.executeJavaScript("document.documentElement.dataset.theme"), 'dark');
    assert.equal(await win.webContents.executeJavaScript("getComputedStyle(document.body).color"), 'rgb(237, 243, 246)');
    assert.equal(await win.webContents.executeJavaScript("document.querySelector('#syncPhone').value"), 'test');
    await win.webContents.executeJavaScript("document.querySelector('#syncStart').click()");
    await new Promise(resolve => setTimeout(resolve, 450));
    assert.equal(await win.webContents.executeJavaScript("document.querySelector('#syncProgress').value"), 40);
    assert.equal(await win.webContents.executeJavaScript("document.querySelector('#chooseBtn').disabled"), true);
    await fs.mkdir(path.join(root, 'release', 'qa'), { recursive: true });
    await fs.writeFile(path.join(root, 'release', 'qa', 'usb-sync-progress.png'), (await win.webContents.capturePage()).toPNG());
    await new Promise(resolve => setTimeout(resolve, 1600));
    assert.match(await win.webContents.executeJavaScript("document.querySelector('#syncStatus').textContent"), /5 added, 3 already present/);
    assert.equal(await win.webContents.executeJavaScript("document.querySelector('#chooseBtn').disabled"), false);
    const sample = '2026-11-11T16:21:23Z,1794414083000,1.0,12.0,7.5,251,100,70,35,31,54,48.00,5.23,15.00,40.0,0.010,2,1';
    folderFiles = [
      { name: 'legacy.csv', content: HEADER + '\n' + sample + '\n' },
      { name: 'gps.csv', content: HEADER + ',GPS_Latitude,GPS_Longitude\n' + sample + ',46.1,11.2\n' },
      { name: 'power.csv', content: HEADER + ',GPS_Latitude,GPS_Longitude,Motor_Power_Source,Motor_Power_Age_ms\n' + sample + ',null,null,controller_electrical,0\n' }
    ];
    await win.webContents.executeJavaScript("loadFolder('C:\\\\Telemetry test folder')");
    assert.deepEqual(await win.webContents.executeJavaScript("telemetrySessions.map(session => session.name)"), ['legacy.csv', 'gps.csv', 'power.csv']);
    assert.equal(await win.webContents.executeJavaScript("telemetrySessions[2].rows[0].Motor_Power_Source"), 'controller_electrical');
    assert.equal(await win.webContents.executeJavaScript("telemetrySessions[2].rows[0].Motor_Watts"), 251);
    assert.match(await win.webContents.executeJavaScript("document.querySelector('#metrics').textContent"), /251\s*W/);
    assert.equal(await win.webContents.executeJavaScript("document.querySelector('#dashboard').classList.contains('hidden')"), false);
    // Exercise the real CSV parser, filters and renderer with recharging between
    // files, ambiguous charging inside a file, and a total greater than 100 pp.
    await win.webContents.executeJavaScript(`
      telemetrySessions = [
        ['2026-09-01', [100, 20]],
        ['2026-09-02', [100, 10]],
        ['2026-09-03', [80, 40, 90, 30]],
        ['2026-09-04', [50, '']]
      ].map(([date, values], index) => buildSession({ name: 'battery-' + index + '.csv', content:
        'Timestamp_ISO,Timestamp_UnixMs,Elapsed_Sec,Battery_Pct,Distance_km\\n' +
        values.map((value, row) => date + 'T10:00:0' + row + 'Z,' +
          (Date.parse(date) + row * 1000) + ',' + row + ',' + value + ',' + row).join('\\n')
      }, index));
      configureFilters();
      document.querySelector('#filterMode').value = 'all';
      applyFilter();
      showPage('overview');
    `);
    const metricCount = await win.webContents.executeJavaScript("document.querySelectorAll('#metrics .metric').length");
    assert.equal(metricCount, 5, 'Dashboard must have exactly 5 metric cards');
    const dropdownValues = await win.webContents.executeJavaScript("Array.from(document.querySelectorAll('#sessionSelect option')).map(el => el.value)");
    assert.deepEqual(dropdownValues, ['3', '2', '1', '0'], 'Single session dropdown options must be in reverse chronological order (most recent first)');
    const cardTops = await win.webContents.executeJavaScript("Array.from(document.querySelectorAll('#metrics .metric')).map(el => Math.round(el.getBoundingClientRect().top))");
    assert.equal(new Set(cardTops).size, 1, 'All metric cards must be on a single row');
    const cardLabels = await win.webContents.executeJavaScript("Array.from(document.querySelectorAll('#metrics .metric-label')).map(el => el.textContent.trim())");
    assert.equal(cardLabels[0], 'Distance');
    assert.equal(cardLabels[1], 'Ride time');
    assert.equal(cardLabels[2], 'Top speed');
    assert.equal(cardLabels[3], 'Motor peak');
    assert.equal(cardLabels[4], 'Battery used');
    const allRideTimeCard = await win.webContents.executeJavaScript("document.querySelectorAll('#metrics .metric')[1].textContent");
    assert.match(allRideTimeCard, /Ride time/);
    assert.match(allRideTimeCard, /aggregated total/);
    const batteryText = () => win.webContents.executeJavaScript("document.querySelector('#batteryChart').textContent + ' ' + document.querySelector('#batteryNote').textContent");
    assert.match(await batteryText(), /170 pp/);
    assert.equal(await win.webContents.executeJavaScript("!!document.querySelector('#batteryDischargeChart')"), false);
    assert.match(await batteryText(), /partial estimate/);
    assert.match(await batteryText(), /2 of 4 sessions/);
    assert.match(await batteryText(), /1 excluded:.*charge increased/);
    assert.match(await batteryText(), /1 excluded:.*missing/);
    assert.equal(await win.webContents.executeJavaScript("document.querySelectorAll('#batteryChart .donut').length"), 0);
    for (const theme of ['light', 'dark']) {
      await win.webContents.executeJavaScript(`document.querySelector('#theme${theme === 'light' ? 'Light' : 'Dark'}').click()`);
      await new Promise(resolve => setTimeout(resolve, 150));
      assert.equal(await win.webContents.executeJavaScript('document.documentElement.dataset.theme'), theme);
      // A hidden window can return its previous compositor frame on first capture.
      await win.webContents.capturePage();
      await new Promise(resolve => setTimeout(resolve, 250));
      await fs.writeFile(path.join(root, 'release', 'qa', 'battery-' + theme + '.png'), (await win.webContents.capturePage()).toPNG());
    }
    await win.webContents.executeJavaScript(`
      document.querySelector('#filterMode').value = 'range';
      document.querySelector('#filterMode').dispatchEvent(new Event('change'));
      document.querySelector('#dateFrom').value = '2026-09-02';
      document.querySelector('#dateTo').value = '2026-09-03';
      document.querySelector('#applyFilter').click();
    `);
    assert.match(await batteryText(), /90 pp/);
    assert.match(await batteryText(), /1 of 2 sessions/);
    const rangeRideTime = await win.webContents.executeJavaScript("document.querySelectorAll('#metrics .metric-value')[1].textContent");
    assert.match(rangeRideTime, /\d+\s*h\s*\d+\s*min\s*\d{2}\s*s/);
    const rangeCardTops = await win.webContents.executeJavaScript("Array.from(document.querySelectorAll('#metrics .metric')).map(el => Math.round(el.getBoundingClientRect().top))");
    assert.equal(new Set(rangeCardTops).size, 1, 'Range metric cards must stay on a single row');
    await win.webContents.executeJavaScript(`
      document.querySelector('#filterMode').value = 'session';
      document.querySelector('#sessionSelect').value = '2';
      document.querySelector('#filterMode').dispatchEvent(new Event('change'));
    `);
    assert.match(await batteryText(), /— pp.*unavailable/);
    assert.equal(await win.webContents.executeJavaScript("!!document.querySelector('#batteryDischargeChart')"), false);
    await win.webContents.executeJavaScript(`
      document.querySelector('#sessionSelect').value = '0';
      document.querySelector('#sessionSelect').dispatchEvent(new Event('change'));
    `);
    assert.match(await batteryText(), /80 pp/);
    assert.match(await batteryText(), /Last reported charge 20%/);
    const sessionRideTime = await win.webContents.executeJavaScript("document.querySelectorAll('#metrics .metric-value')[1].textContent");
    assert.match(sessionRideTime, /\d+\s*h\s*\d+\s*min\s*\d{2}\s*s/);
    const sessionCardTops = await win.webContents.executeJavaScript("Array.from(document.querySelectorAll('#metrics .metric')).map(el => Math.round(el.getBoundingClientRect().top))");
    assert.equal(new Set(sessionCardTops).size, 1, 'Single session metric cards must stay on a single row');
    assert.equal(await win.webContents.executeJavaScript("!!document.querySelector('#batteryDischargeChart svg')"), true);
    assert.match(await win.webContents.executeJavaScript("document.querySelector('#batteryDischargeChart').textContent"), /100%/);
    // ApexGo rows without a display must not count as an empty battery or draw a marker at 0%.
    await win.webContents.executeJavaScript(`
      telemetrySessions = [buildSession({ name: 'gps-only.csv', content:
        'Timestamp_ISO,Timestamp_UnixMs,Elapsed_Sec,Motor_Temp_C,Controller_Temp_C,Battery_Pct,Battery_Voltage_V,Range_Est_km,Motor_Power_Source,Motor_Power_Age_ms\\n' +
        '2026-09-01T10:00:00Z,1000,0,0,0,0,0.00,0.0,unavailable,3001\\n' +
        '2026-09-01T10:01:00Z,61000,60,35,31,88,48.00,44.0,controller_electrical,90\\n' +
        '2026-09-01T10:02:00Z,121000,120,35,31,80,47.00,40.0,controller_electrical,90\\n' +
        '2026-09-01T10:03:00Z,181000,180,0,0,0,0.00,0.0,unavailable,3001'
      }, 0)];
      configureFilters(); applyFilter();
    `);
    assert.match(await batteryText(), /8 pp/);
    assert.match(await batteryText(), /Last reported charge 80% . estimated range 40 km/);
    const markerAt = index => win.webContents.executeJavaScript(`(() => {
      focusSample(telemetrySessions[0].rows[${index}].Sample_Id);
      const chart = document.querySelector('#batteryDischargeChart');
      return { hidden: chart.querySelector('.hover-dot').classList.contains('hidden'), tooltip: chart.querySelector('.chart-tooltip').textContent };
    })()`);
    const gpsOnlyMarker = await markerAt(3), batteryMarker = await markerAt(2);
    assert.equal(gpsOnlyMarker.hidden, true);
    assert.doesNotMatch(gpsOnlyMarker.tooltip, /\b0\s*%/);
    assert.equal(batteryMarker.hidden, false);
    assert.match(batteryMarker.tooltip, /80\s*%/);
    // Use uneven timestamps and a threshold-sized decline to check time spacing,
    // step geometry, percentage tooltip and chart removal on subsequent filters.
    await win.webContents.executeJavaScript(`
      telemetrySessions = [buildSession({ name: 'discharge.csv', content:
        'Timestamp_ISO,Timestamp_UnixMs,Elapsed_Sec,Battery_Pct\\n' +
        '2026-09-01T10:00:00Z,1000,0,100\\n' +
        '2026-09-01T10:01:00Z,61000,60,98\\n' +
        '2026-09-01T10:10:00Z,601000,600,95'
      }, 0)];
      configureFilters(); applyFilter();
    `);
    const points = await win.webContents.executeJavaScript("document.querySelector('#batteryDischargeChart polyline').getAttribute('points').split(' ').map(point => point.split(',').map(Number))");
    assert.equal(points.length, 5);
    assert.ok(Math.abs((points[1][0] - points[0][0]) / (points[4][0] - points[0][0]) - 0.1) < 0.001);
    await win.webContents.executeJavaScript(`
      const chart = document.querySelector('#batteryDischargeChart');
      const rect = chart.querySelector('svg').getBoundingClientRect();
      chart.dispatchEvent(new MouseEvent('mousemove', { clientX: rect.left + rect.width / 2, clientY: rect.top + 70 }));
    `);
    assert.match(await win.webContents.executeJavaScript("document.querySelector('#batteryDischargeChart .chart-tooltip').textContent"), /Reported charge: 98 %/);
    // Axis glyphs retain their CSS size and proportions on laptop/2K windows,
    // at application zoom, and after rendering while the overview is hidden.
    const checkChartAxes = async () => {
      for (let attempt = 0; attempt < 160; attempt++) {
        const charts = await win.webContents.executeJavaScript(`
          [...document.querySelectorAll('.chart-svg')].map(svg => {
            const rect = svg.getBoundingClientRect(), box = svg.viewBox.baseVal;
            const labels = [...svg.querySelectorAll('.axis')].map(label => {
              const matrix = label.getScreenCTM(), bounds = label.getBoundingClientRect();
              return { scaleX: matrix.a, scaleY: matrix.d, font: getComputedStyle(label).fontSize,
                inside: bounds.left >= rect.left - 1 && bounds.right <= rect.right + 1 };
            });
            return { matches: Math.abs(rect.width - box.width) < 0.1 && Math.abs(rect.height - box.height) < 0.1, labels };
          })
        `);
        if (charts.length === 3 && charts.every(chart => chart.matches)) {
          for (const chart of charts) for (const label of chart.labels) {
            assert.ok(Math.abs(label.scaleX - label.scaleY) < 0.001, 'axis text must scale uniformly');
            assert.ok(Math.abs(label.scaleX - 1) < 0.001, 'axis text must retain its CSS size');
            assert.equal(label.font, '11px');
            assert.ok(label.inside, 'axis labels fit the chart');
          }
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.fail('Charts did not resize to their rendered dimensions');
    };
    // Hidden Electron windows can defer layout/zoom commits until invalidated or captured.
    // On fractional-DPI Linux X11 displays, window bounds/content dimensions round by a few DIP pixels.
    const contentTolerance = process.platform === 'linux' ? 6 : 0;
    const viewportTolerance = process.platform === 'linux' ? 2 : 1;
    const waitForViewportWidth = async (requestedWidth, factor, label) => {
      let actualWidth;
      let contentWidth;
      for (let attempt = 0; attempt < 160; attempt++) {
        contentWidth = win.getContentSize()[0];
        actualWidth = await win.webContents.executeJavaScript('innerWidth');
        const expectedWidth = contentWidth / factor;
        if (Math.abs(contentWidth - requestedWidth) <= contentTolerance && Math.abs(actualWidth - expectedWidth) < viewportTolerance) return;
        if (attempt === 5) win.webContents.invalidate();
        if (attempt === 20 || attempt === 60) await win.webContents.capturePage();
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.ok(Math.abs(contentWidth - requestedWidth) <= contentTolerance, `expected ${label} content width near ${requestedWidth}px, got ${contentWidth}px`);
      assert.ok(Math.abs(actualWidth - contentWidth / factor) < viewportTolerance, `expected ${label} ${contentWidth / factor}px viewport, got ${actualWidth}px`);
    };
    for (const theme of ['light', 'dark']) {
      await win.webContents.executeJavaScript(`document.querySelector('#theme${theme === 'light' ? 'Light' : 'Dark'}').click(); focusSample('0:1');`);
      for (const [width, height, zoom] of [[1920, 1080, 1], [2560, 1440, 1], [1920, 1080, 1.25], [1060, 900, 1]]) {
        const previousZoom = win.webContents.getZoomFactor();
        win.setContentSize(width, height);
        await waitForViewportWidth(width, previousZoom, 'resized');
        win.webContents.setZoomFactor(zoom);
        win.webContents.invalidate();
        await waitForViewportWidth(width, zoom, 'zoomed');
        await checkChartAxes();
        assert.deepEqual(await win.webContents.executeJavaScript("[...document.querySelectorAll('.chart-wrap')].map(chart => chart.dataset.focusId)"), ['0:1', '0:1', '0:1']);
        if (zoom === 1 && width >= 1920) {
          await win.webContents.executeJavaScript("focusSample(null); document.querySelector('.grid').scrollIntoView({block: 'start'});");
          await win.webContents.capturePage();
          await new Promise(resolve => setTimeout(resolve, 150));
          await fs.writeFile(path.join(root, 'release', 'qa', `chart-axes-${width}-${theme}.png`), (await win.webContents.capturePage()).toPNG());
          await win.webContents.executeJavaScript("focusSample('0:1');");
        }
      }
    }
    await win.webContents.executeJavaScript("showPage('import'); applyFilter();");
    win.setSize(1440, 1060);
    await win.webContents.executeJavaScript("showPage('overview');");
    await checkChartAxes();
    assert.equal(await win.webContents.executeJavaScript('chartLayouts.size'), 3);
    await win.webContents.executeJavaScript("document.querySelector('.content').scrollTop = 0;");
    for (const theme of ['light', 'dark']) {
      await win.webContents.executeJavaScript(`document.querySelector('#theme${theme === 'light' ? 'Light' : 'Dark'}').click()`);
      await win.webContents.capturePage();
      await new Promise(resolve => setTimeout(resolve, 300));
      await fs.writeFile(path.join(root, 'release', 'qa', 'battery-discharge-' + theme + '.png'), (await win.webContents.capturePage()).toPNG());
    }
    for (const mode of ['all', 'range']) {
      await win.webContents.executeJavaScript(`document.querySelector('#filterMode').value = '${mode}'; applyFilter();`);
      assert.equal(await win.webContents.executeJavaScript("!!document.querySelector('#batteryDischargeChart')"), false);
    }
    await win.webContents.executeJavaScript(`
      document.querySelector('#filterMode').value = 'session';
      telemetrySessions[0].rows[2].Battery_Pct = 96;
      applyFilter();
    `);
    assert.equal(await win.webContents.executeJavaScript("!!document.querySelector('#batteryDischargeChart')"), false);
    assert.equal(await win.webContents.executeJavaScript("document.querySelector('#extendedPanel').classList.contains('hidden')"), true);
    // Load a 31-column extended hardware telemetry CSV and verify #extendedPanel renders and hides cleanly when returning to legacy.
    await win.webContents.executeJavaScript(`
      const extHeader = 'Timestamp_ISO,Timestamp_UnixMs,Elapsed_Sec,Speed_kmh,Speed_mph,Motor_Watts,Rider_Watts,Cadence_RPM,Motor_Temp_C,Controller_Temp_C,Battery_Pct,Battery_Voltage_V,Battery_Current_A,Efficiency_Wh_km,Range_Est_km,Distance_km,Assist_Level,Light_On,GPS_Latitude,GPS_Longitude,Motor_Power_Source,Motor_Power_Age_ms,Extended_Source,Extended_Age_ms,OSF_Riding_Mode,OSF_Flags,PWM_Duty_Pct,Motor_ERPS,Pedal_Torque_Delta,Controller_Wh_Session,Controller_Wh_Total';
      const extRows = [
        '2026-12-01T10:00:00Z,1796119200000,0,22.0,13.7,250,120,76,40,35,90,48.6,5.1,11.3,45.0,0.000,2,1,46.1000,11.2000,controller_electrical,120,controller_hardware,120,4,16,64,410,185,5.2,1420.5',
        '2026-12-01T10:00:05Z,1796119205000,5,24.0,14.9,0,0,0,40,35,89,0.0,0.0,0.0,44.8,0.030,2,1,46.1002,11.2002,unavailable,3200,unavailable,3200,0,0,0,0,0,-1.0,-1.0'
      ];
      telemetrySessions = [buildSession({ name: 'extended-ride.csv', content: extHeader + '\\n' + extRows.join('\\n') }, 0)];
      configureFilters();
      document.querySelector('#filterMode').value = 'all';
      applyFilter();
      focusSample('0:0');
    `);
    assert.equal(await win.webContents.executeJavaScript("document.querySelector('#extendedPanel').classList.contains('hidden')"), false);
    assert.match(await win.webContents.executeJavaScript("document.querySelector('#extendedCoverage').textContent"), /1 of 2 hardware samples/);
    assert.match(await win.webContents.executeJavaScript("document.querySelector('#extendedCards').textContent"), /eMTB Assist:100%/);
    assert.match(await win.webContents.executeJavaScript("document.querySelector('#extendedCards').textContent"), /48\.6 V/);
    assert.match(await win.webContents.executeJavaScript("document.querySelector('#extendedSampleBar').textContent"), /eMTB Assist \[Street\].*48\.6 V.*PWM 64%.*ERPS 410/);
    assert.equal(await win.webContents.executeJavaScript("document.querySelectorAll('#metrics .metric').length"), 5);
    assert.equal(await win.webContents.executeJavaScript("document.querySelectorAll('.chart-svg').length"), 2);
    await win.webContents.executeJavaScript(`
      telemetrySessions = [buildSession({ name: 'legacy-back.csv', content: 'Timestamp_ISO,Timestamp_UnixMs,Elapsed_Sec,Speed_kmh,Battery_Pct\\n2026-12-01T10:00:00Z,1000,0,20,90' }, 0)];
      configureFilters(); applyFilter();
    `);
    assert.equal(await win.webContents.executeJavaScript("document.querySelector('#extendedPanel').classList.contains('hidden')"), true);
    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(root, 'release', 'qa', 'ui-smoke-result.json'), JSON.stringify({ passed: true, checked: ['phone selection', 'progress', 'disabled controls', 'summary', 'empty destination', 'battery totals above 100', 'battery exclusions', 'all/date/single filters', 'battery light/dark themes', 'undistorted chart axes at 1080p/2K/125% zoom', 'chart focus after resizing', 'hidden-page chart initialization'] }));
    console.log('UI smoke passed: sync, themes, battery totals, charging, missing readings, all/date/single filters, chart axes at 1080p/2K/125% zoom and hidden-page resizing.');
    app.exit(0);
  } catch (error) { await fs.writeFile(path.join(root, 'release', 'qa', 'ui-smoke-result.json'), JSON.stringify({ passed: false, error: error.message })); console.error(error); app.exit(1); }
});
