const { spawn } = require('node:child_process');
const path = require('node:path');

function runTest(file, args = []) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    // Sandboxed CI runners have no usable GPU (Linux always, macOS virtualized runners too).
    const electronArgs = process.platform === 'linux' || (process.platform === 'darwin' && process.env.CI) ? ['--disable-gpu'] : [];
    const child = spawn(require('electron'), [...electronArgs, path.join(__dirname, '..', 'test', file), ...args], { windowsHide: true, stdio: 'inherit', env });
    child.on('error', reject);
    child.on('exit', code => {
      if (code === 0) resolve();
      else reject(new Error(`${file} exited with code ${code}`));
    });
  });
}

(async () => {
  try {
    await runTest('ui-smoke.cjs');
    await runTest('gps-map.cjs');
    await runTest('example-telemetry-ui.cjs');
    await runTest('i18n-ui.cjs');
    await runTest('ai-ui.cjs');
    await runTest('window-persistence.cjs');
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
})();
