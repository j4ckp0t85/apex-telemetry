// Electron integration test verifying window resizing, maximizing, persistence, and reopening.
const { app, BrowserWindow, screen } = require('electron');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { resolveWindowState, trackWindowState } = require('../lib/window-state');

const root = path.join(__dirname, '..');
const profileDir = path.join(root, 'release', 'qa', 'window-state-test-profile');
const boundsTolerance = process.platform === 'linux' ? 8 : 0;
app.setPath('userData', profileDir);

setTimeout(() => {
  console.error('Window persistence test timed out');
  app.exit(1);
}, 25000).unref();

function settingsFile() {
  return path.join(profileDir, 'settings.json');
}

function readSettings() {
  try {
    return JSON.parse(fsSync.readFileSync(settingsFile(), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e;
  }
}

function writeSettings(data) {
  fsSync.mkdirSync(profileDir, { recursive: true });
  fsSync.writeFileSync(settingsFile(), JSON.stringify(data, null, 2), 'utf8');
}

async function waitForMaximized(win, expected) {
  for (let i = 0; i < 60; i++) {
    if (win.isMaximized() === expected) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

app.whenReady().then(async () => {
  try {
    await fs.rm(profileDir, { recursive: true, force: true });
    await fs.mkdir(profileDir, { recursive: true });

    // Step 1: Launch with no prior settings -> defaults to 1440x960 (or clamped to display work area)
    const displays = screen.getAllDisplays();
    const maxAreaWidth = displays.reduce((max, d) => Math.max(max, d.workArea?.width || d.bounds?.width || 0), 0);
    const maxAreaHeight = displays.reduce((max, d) => Math.max(max, d.workArea?.height || d.bounds?.height || 0), 0);
    const expectedDefaultWidth = (maxAreaWidth >= 1060 && 1440 > maxAreaWidth) ? maxAreaWidth : 1440;
    const expectedDefaultHeight = (maxAreaHeight >= 720 && 960 > maxAreaHeight) ? maxAreaHeight : 960;

    let state1 = resolveWindowState(readSettings().windowState, displays);
    assert.equal(state1.width, expectedDefaultWidth);
    assert.equal(state1.height, expectedDefaultHeight);
    assert.equal(state1.isMaximized, false);

    const win1 = new BrowserWindow({
      show: false,
      width: state1.width,
      height: state1.height,
      minWidth: 1060,
      minHeight: 720
    });

    const tracker1 = trackWindowState(win1, updated => {
      writeSettings({ ...readSettings(), windowState: updated });
    }, {
      initialState: state1,
      onSyncSave: updated => {
        writeSettings({ ...readSettings(), windowState: updated });
      }
    });

    // User manually resizes the window
    const targetResizeWidth = maxAreaWidth >= 1250 ? 1250 : 1060;
    const targetResizeHeight = maxAreaHeight >= 820 ? 820 : 720;
    win1.setBounds({ width: targetResizeWidth, height: targetResizeHeight, x: 60, y: 70 });
    const actualBounds1 = win1.getBounds();
    assert.ok(Math.abs(actualBounds1.width - targetResizeWidth) <= boundsTolerance);
    assert.ok(Math.abs(actualBounds1.height - targetResizeHeight) <= boundsTolerance);
    win1.emit('resize');
    win1.emit('move');

    // Close window 1
    win1.close();
    tracker1.destroy();

    const savedAfterStep1 = readSettings().windowState;
    assert.ok(savedAfterStep1, 'windowState should be saved');
    assert.equal(savedAfterStep1.width, actualBounds1.width);
    assert.equal(savedAfterStep1.height, actualBounds1.height);
    assert.equal(savedAfterStep1.isMaximized, false);

    // Step 2: Reopen window -> restores resized bounds, user maximizes it
    let state2 = resolveWindowState(readSettings().windowState, displays);
    assert.equal(state2.width, actualBounds1.width);
    assert.equal(state2.height, actualBounds1.height);
    assert.equal(state2.isMaximized, false);

    const win2 = new BrowserWindow({
      show: false,
      width: state2.width,
      height: state2.height,
      minWidth: 1060,
      minHeight: 720
    });
    const actualBounds2 = win2.getBounds();
    assert.ok(Math.abs(actualBounds2.width - state2.width) <= boundsTolerance);
    assert.ok(Math.abs(actualBounds2.height - state2.height) <= boundsTolerance);

    const tracker2 = trackWindowState(win2, updated => {
      writeSettings({ ...readSettings(), windowState: updated });
    }, {
      initialState: state2,
      onSyncSave: updated => {
        writeSettings({ ...readSettings(), windowState: updated });
      }
    });

    // User maximizes the window
    win2.maximize();
    await waitForMaximized(win2, true);
    assert.equal(win2.isMaximized(), true);

    // Close window while maximized
    win2.close();
    tracker2.destroy();

    const savedAfterStep2 = readSettings().windowState;
    assert.ok(savedAfterStep2, 'windowState should be saved');
    assert.equal(savedAfterStep2.isMaximized, true);
    // Unmaximized dimensions must be preserved
    assert.equal(savedAfterStep2.width, actualBounds2.width);
    assert.equal(savedAfterStep2.height, actualBounds2.height);

    // Step 3: Reopen window -> auto opens in full size (maximized)
    let state3 = resolveWindowState(readSettings().windowState, displays);
    assert.equal(state3.isMaximized, true);

    const win3 = new BrowserWindow({
      show: false,
      width: state3.width,
      height: state3.height,
      minWidth: 1060,
      minHeight: 720
    });

    if (state3.isMaximized) {
      win3.maximize();
      await waitForMaximized(win3, true);
    }

    assert.equal(win3.isMaximized(), true, 'Window should auto open in full size (maximized)');

    const tracker3 = trackWindowState(win3, updated => {
      writeSettings({ ...readSettings(), windowState: updated });
    }, {
      initialState: state3,
      onSyncSave: updated => {
        writeSettings({ ...readSettings(), windowState: updated });
      }
    });

    // User unmaximizes
    win3.unmaximize();
    await waitForMaximized(win3, false);
    assert.equal(win3.isMaximized(), false);

    // Close window
    win3.close();
    tracker3.destroy();

    const savedAfterStep3 = readSettings().windowState;
    assert.equal(savedAfterStep3.isMaximized, false);
    assert.ok(Math.abs(savedAfterStep3.width - savedAfterStep2.width) <= boundsTolerance);
    assert.ok(Math.abs(savedAfterStep3.height - savedAfterStep2.height) <= boundsTolerance);

    console.log('Window persistence integration test passed successfully!');
    app.exit(0);
  } catch (error) {
    console.error('Window persistence integration test failed:', error);
    app.exit(1);
  }
});
