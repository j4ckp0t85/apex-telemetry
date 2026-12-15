// Verifies the macOS DMGs produced by scripts/dist-mac.js without trusting electron-builder's logs:
// minimum macOS version, Electron line, architecture, ad-hoc signature, bundled MTP helper/libraries and locales.
// Usage: node scripts/verify-mac-dist.js [--launch]   (--launch also starts each app built for the host architecture)
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const pkg = require(path.join(root, 'package.json'));
const launch = process.argv.includes('--launch');
const sh = (cmd, args) => execFileSync(cmd, args, {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, killSignal: 'SIGKILL'
}).trim();
const plist = (file, key) => sh('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, file]);
const archs = file => sh('lipo', ['-archs', file]).split(/\s+/).sort();
const versionValue = text => text.split('.').map(Number).reduce((sum, part, index) => sum + part * 1000 ** (2 - index), 0);
function minos(file) {
  // vtool prints one "minos" line per architecture slice; report the highest requirement.
  const values = [...sh('vtool', ['-show-build', file]).matchAll(/minos ([\d.]+)/g)].map(match => match[1]);
  if (!values.length) throw new Error(`No LC_BUILD_VERSION in ${file}`);
  return values.sort((a, b) => versionValue(b) - versionValue(a))[0];
}

const builds = [
  { dir: 'release', label: 'macOS', electron: pkg.devDependencies.electron, minimum: pkg.build.mac.minimumSystemVersion },
  { dir: path.join('release', 'macos12'), label: 'macOS12', electron: pkg.macLegacy.electronVersion, minimum: pkg.macLegacy.minimumSystemVersion }
];
const failures = [];
const check = (condition, message) => { if (!condition) failures.push(message); };

async function launchSmoke(app, name) {
  const executable = path.join(app, 'Contents', 'MacOS', pkg.build.productName);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-launch-'));
  console.log('  Checking dashboard startup and shutdown (GPU disabled)');
  try {
    const child = spawn(executable, ['--remote-debugging-pipe', `--user-data-dir=${profile}`], {
      env: { ...process.env, APEX_TELEMETRY_DISABLE_GPU: '1' },
      stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe']
    });
    const [, , errors, input, output] = child.stdio;
    let stderr = '';
    errors.on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });

    await new Promise((resolve, reject) => {
      let failure;
      let ready = false;
      let buffer = '';
      let sessionId;
      let poll;
      let timer = setTimeout(() => stop('dashboard did not initialize within 30 s'), 30000);
      function stop(message) {
        failure ??= message;
        child.kill('SIGKILL');
      }
      function send(id, method, params, session) {
        // Chromium's private debugging pipe uses NUL-delimited JSON instead of a listening port.
        input.write(`${JSON.stringify({ id, method, params, sessionId: session })}\0`);
      }
      function handle({ id, result, error }) {
        if (error) throw new Error(error.message);
        if (id === 1) {
          const target = result.targetInfos.find(info => info.type === 'page' && info.url.endsWith('/src/index_en.html'));
          if (target) send(2, 'Target.attachToTarget', { targetId: target.targetId, flatten: true });
          else poll = setTimeout(() => send(1, 'Target.getTargets'), 250);
        } else if (id === 2 || id === 3) {
          if (id === 2) sessionId = result.sessionId;
          if (id === 3 && result.result.value === true) {
            ready = true;
            clearTimeout(timer);
            timer = setTimeout(() => stop('app did not quit within 5 s of Browser.close'), 5000);
            send(4, 'Browser.close');
          } else {
            const expression = `document.querySelector('#appVersion')?.textContent === ${JSON.stringify(pkg.version)}`;
            poll = setTimeout(() => send(3, 'Runtime.evaluate', { expression, returnByValue: true }, sessionId), 250);
          }
        }
      }
      child.once('error', error => stop(error.message));
      for (const stream of [input, output]) stream.on('error', error => {
        if (!ready || error.code !== 'EPIPE') stop(error.message);
      });
      child.once('close', (code, signal) => {
        clearTimeout(poll);
        clearTimeout(timer);
        if (failure || !ready || code !== 0 || signal) {
          reject(new Error(`${name}: ${failure ?? `app exited ${ready ? 'after' : 'before'} dashboard readiness (${signal ?? code})`}\n${stderr}`));
        } else resolve();
      });
      output.setEncoding('utf8');
      output.on('data', chunk => {
        buffer += chunk;
        let end;
        while (!failure && (end = buffer.indexOf('\0')) !== -1) {
          const message = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          try { handle(JSON.parse(message)); }
          catch (error) { stop(`startup protocol failed: ${error.message}`); }
        }
      });
      send(1, 'Target.getTargets');
    });
    console.log('  Dashboard initialized and app quit cleanly');
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

(async () => {
  let count = 0;
  for (const build of builds) {
    const dir = path.join(root, build.dir);
    for (const arch of ['x64', 'arm64']) {
      const name = `ApexTelemetry-${pkg.version}-${build.label}-${arch}.dmg`;
      const dmg = path.join(dir, name);
      if (!fs.existsSync(dmg)) { check(false, `Missing ${path.relative(root, dmg)}`); continue; }
      count++;
      console.log(`Verifying ${path.relative(root, dmg)}`);
      sh('hdiutil', ['verify', dmg]);
      const mount = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-dmg-'));
      sh('hdiutil', ['attach', dmg, '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount]);
      try {
        const app = path.join(mount, `${pkg.build.productName}.app`);
        const contents = path.join(app, 'Contents');
        const info = path.join(contents, 'Info.plist');
        check(fs.existsSync(path.join(mount, 'Applications')), `${name}: missing /Applications shortcut`);
        const minimum = plist(info, 'LSMinimumSystemVersion');
        check(versionValue(minimum) === versionValue(build.minimum), `${name}: LSMinimumSystemVersion is ${minimum}, expected ${build.minimum}`);
        check(plist(info, 'CFBundleIdentifier') === pkg.build.appId, `${name}: unexpected bundle identifier`);
        const framework = path.join(contents, 'Frameworks', 'Electron Framework.framework');
        const electronVersion = plist(path.join(framework, 'Resources', 'Info.plist'), 'CFBundleVersion');
        check(electronVersion === build.electron, `${name}: Electron ${electronVersion}, expected ${build.electron}`);
        const executable = path.join(contents, 'MacOS', pkg.build.productName);
        const expectedArch = arch === 'x64' ? 'x86_64' : 'arm64';
        check(archs(executable).join() === expectedArch, `${name}: executable architectures ${archs(executable)}`);
        check(versionValue(minos(executable)) <= versionValue(build.minimum), `${name}: executable requires macOS ${minos(executable)}`);

        const helper = path.join(contents, 'Resources', 'mtp', 'MtpReader');
        const libs = ['libmtp.9.dylib', 'libusb-1.0.0.dylib'].map(lib => path.join(contents, 'Resources', 'mtp', 'lib', lib));
        for (const file of [helper, ...libs]) {
          if (!fs.existsSync(file)) { check(false, `${name}: missing ${path.relative(app, file)}`); continue; }
          check(archs(file).join() === 'arm64,x86_64', `${name}: ${path.basename(file)} is not universal`);
          check(versionValue(minos(file)) <= versionValue(build.minimum), `${name}: ${path.basename(file)} requires macOS ${minos(file)}`);
        }
        check((fs.statSync(helper).mode & 0o111) !== 0, `${name}: MtpReader is not executable`);
        check(fs.existsSync(path.join(contents, 'Resources', 'mtp', 'lib', 'licenses', 'SOURCES.txt')), `${name}: missing LGPL source notice`);
        check(!fs.existsSync(path.join(contents, 'Resources', 'mtp', 'lib', '.versions')), `${name}: build stamp was packaged`);
        const devices = sh(helper, ['devices']);
        check(Array.isArray(JSON.parse(devices)), `${name}: MtpReader devices did not return a JSON array`);

        const lproj = fs.readdirSync(path.join(framework, 'Resources')).filter(file => file.endsWith('.lproj'));
        for (const required of ['en', 'it', 'pt_BR', 'pt_PT', 'es_419', 'zh_CN', 'zh_TW', 'fil', 'it_FEMININE']) {
          check(lproj.includes(`${required}.lproj`), `${name}: missing ${required}.lproj`);
        }
        check(!lproj.includes('pl.lproj'), `${name}: unused locales were not pruned`);

        try { sh('codesign', ['--verify', '--deep', '--strict', app]); }
        catch (error) { check(false, `${name}: codesign verification failed: ${error.stderr || error.message}`); }
        if (launch && expectedArch === os.arch().replace('x64', 'x86_64')) await launchSmoke(app, name);
      } finally {
        sh('hdiutil', ['detach', mount, '-force']);
        fs.rmSync(mount, { recursive: true, force: true });
      }
    }
  }
  if (failures.length) {
    console.error(`\n${failures.length} problem(s):\n- ${failures.join('\n- ')}`);
    process.exitCode = 1;
  } else console.log(`All ${count} macOS DMGs verified.`);
})().catch(error => { console.error(error); process.exitCode = 1; });
