const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Writable } = require('node:stream');
const crypto = require('node:crypto');
const { WpdTransport, createTransport, isSupportedPlatform, resolveHelperPath } = require('../lib/wpd-transport');
const { sync, HEADER, EXTENDED_HEADER, hash } = require('../lib/sync-engine');

test('isSupportedPlatform and resolveHelperPath select Windows WPD and Linux/macOS MTP helpers', () => {
  assert.equal(isSupportedPlatform('win32'), true);
  assert.equal(isSupportedPlatform('linux'), true);
  assert.equal(isSupportedPlatform('darwin'), true);
  assert.equal(isSupportedPlatform('freebsd'), false);

  const root = path.join(__dirname, '..');
  assert.equal(resolveHelperPath({ isPackaged: false }, 'win32'), path.join(root, 'native', 'bin', 'WpdReader.exe'));
  assert.equal(resolveHelperPath({ isPackaged: false }, 'linux'), path.join(root, 'native', 'bin', 'MtpReader'));
  assert.equal(resolveHelperPath({ isPackaged: false }, 'darwin'), path.join(root, 'native', 'bin', 'MtpReader'));
  assert.equal(resolveHelperPath({ isPackaged: false }, 'freebsd'), null);

  const prevResources = process.resourcesPath;
  process.resourcesPath = path.join(os.tmpdir(), 'apex-res');
  try {
    assert.equal(resolveHelperPath({ isPackaged: true }, 'win32'), path.join(process.resourcesPath, 'wpd', 'WpdReader.exe'));
    assert.equal(resolveHelperPath({ isPackaged: true }, 'linux'), path.join(process.resourcesPath, 'mtp', 'MtpReader'));
    assert.equal(resolveHelperPath({ isPackaged: true }, 'darwin'), path.join(process.resourcesPath, 'mtp', 'MtpReader'));
  } finally {
    process.resourcesPath = prevResources;
  }

  if (isSupportedPlatform(process.platform)) {
    const transport = createTransport({ isPackaged: false });
    assert.ok(transport instanceof WpdTransport);
    assert.equal(transport.helper, resolveHelperPath({ isPackaged: false }, process.platform));
  }
});

test('WpdTransport parses BOM JSON, streams reads, enforces manifest cap, and trims stderr', async t => {
  if (process.platform === 'win32') {
    t.skip('Uses POSIX shebang mock helper; Linux MtpReader tests cover native binary.');
    return;
  }
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'apex-mtp-mock-'));
  const helper = path.join(dir, 'mock-helper');
  const script = [
    `#!${process.execPath}`,
    'const [cmd, dev, entry] = process.argv.slice(2);',
    'if (cmd === "devices") process.stdout.write("\\uFEFF" + JSON.stringify([{ id: "gvfs:mtp://phone/", name: "Mock Phone", size: 0 }]));',
    'else if (cmd === "list") process.stdout.write(JSON.stringify([{ id: "gvfs:mtp://phone/a.csv", name: "a.csv", size: 12 }]));',
    'else if (cmd === "read" && entry === "ok") process.stdout.write("hello,world\\n");',
    'else if (cmd === "read" && entry === "huge") process.stdout.write(Buffer.alloc(70000, 65));',
    'else if (cmd === "read" && entry === "slow") setTimeout(() => process.stdout.write("late"), 5000);',
    'else { process.stderr.write("Phone storage is unavailable.\\n"); process.exit(1); }'
  ].join('\n');
  await fsp.writeFile(helper, script, { mode: 0o755 });
  try {
    const transport = new WpdTransport(helper);
    const devices = await transport.devices();
    assert.deepEqual(devices, [{ id: 'gvfs:mtp://phone/', name: 'Mock Phone', size: 0 }]);
    const list = await transport.list(devices[0]);
    assert.equal(list[0].name, 'a.csv');

    const chunks = [];
    await transport.read(devices[0], { id: 'ok' }, new Writable({
      write(chunk, _, done) { chunks.push(chunk); done(); }
    }));
    assert.equal(Buffer.concat(chunks).toString('utf8'), 'hello,world\n');

    await assert.rejects(
      transport.readSmall(devices[0], { id: 'huge' }),
      /Completion manifest exceeds 64 KiB\./
    );
    await assert.rejects(
      transport.read(devices[0], { id: 'bad' }, new Writable({ write(_, __, done) { done(); } })),
      /^Error: Phone storage is unavailable\.$/
    );

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(
      transport.read(devices[0], { id: 'slow' }, new Writable({ write(_, __, done) { done(); } }), ac.signal)
    );
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('Linux MtpReader native binary validates arguments, rejects traversal, and emits valid JSON', { skip: process.platform !== 'linux' }, () => {
  execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'build-mtp.js')], { stdio: 'inherit' });
  const bin = resolveHelperPath({ isPackaged: false }, 'linux');
  assert.ok(fs.existsSync(bin), 'MtpReader binary must exist after build-mtp.js');

  const devicesRaw = execFileSync(bin, ['devices'], { encoding: 'utf8' });
  const parsed = JSON.parse(devicesRaw);
  assert.ok(Array.isArray(parsed));

  assert.throws(
    () => execFileSync(bin, [], { stdio: 'pipe' }),
    err => err.status === 1 && /Expected devices, list or read/.test(err.stderr.toString())
  );
  assert.throws(
    () => execFileSync(bin, ['read', 'gvfs:mtp://dev/'], { stdio: 'pipe' }),
    err => err.status === 1 && /Missing object ID/.test(err.stderr.toString())
  );
  assert.throws(
    () => execFileSync(bin, ['read', 'gvfs:mtp://dev/', 'gvfs:file:///etc/passwd'], { stdio: 'pipe' }),
    err => err.status === 1 && /Invalid phone object URI\./.test(err.stderr.toString())
  );
  assert.throws(
    () => execFileSync(bin, ['read', 'gvfs:mtp://dev/', 'gvfs:mtp://dev/%2e%2e/etc/passwd'], { stdio: 'pipe' }),
    err => err.status === 1 && /Invalid phone object URI\./.test(err.stderr.toString())
  );
  assert.throws(
    () => execFileSync(bin, ['read', 'libmtp:busdev:1:1', 'libmtp:notanumber'], { stdio: 'pipe' }),
    err => err.status === 1 && /Invalid phone object ID\./.test(err.stderr.toString())
  );
});

test('macOS MtpReader universal binary validates arguments and emits valid JSON', { skip: process.platform !== 'darwin' }, () => {
  execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'build-native.js')], { stdio: 'inherit' });
  const bin = resolveHelperPath({ isPackaged: false }, 'darwin');
  assert.ok(fs.existsSync(bin), 'MtpReader binary must exist after build-native.js');
  assert.deepEqual(execFileSync('lipo', ['-archs', bin], { encoding: 'utf8' }).trim().split(/\s+/).sort(), ['arm64', 'x86_64']);

  assert.ok(Array.isArray(JSON.parse(execFileSync(bin, ['devices'], { encoding: 'utf8' }))));
  const fails = (args, pattern) => assert.throws(
    () => execFileSync(bin, args, { stdio: 'pipe' }),
    err => err.status === 1 && pattern.test(err.stderr.toString())
  );
  fails([], /^Expected devices, list or read$/);
  fails(['read', 'libmtp:busdev:1:1'], /^Missing object ID$/);
  for (const entry of ['gvfs:file:///etc/passwd', 'libmtp:notanumber', 'libmtp:-1', 'libmtp:4294967296', '../etc/passwd']) {
    fails(['read', 'libmtp:busdev:1:1', entry], /^Invalid phone object ID\.$/);
  }
  fails(['list', 'gvfs:mtp://dev/'], /^Phone storage is unavailable\. Unlock the phone and select File transfer\.$/);
});

for (const [header, suffix] of [
  [HEADER, ''],
  [EXTENDED_HEADER, ',46.1,11.2,controller_electrical,120,controller_hardware,120,4,16,64,410,185,-1.0,1420.5']
]) test(`sync() transfers ${header.split(',').length}-column CSVs end-to-end over a mock Linux MTP helper`, { skip: process.platform === 'win32' }, async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'apex-sync-mtp-e2e-'));
  const dest = path.join(dir, 'dest');
  await fsp.mkdir(dest, { recursive: true });
  const helper = path.join(dir, 'mtp-helper');

  const sessionId = crypto.randomUUID();
  const csvName = `telemetry_session_20261010T100000000Z_${sessionId}.csv`;
  const row = '2026-10-10T10:00:00.000Z,1791626400000,1.0,20.0,12.4,300,100,70,35,31,90,52.00,5.77,15.00,56.0,0.010,2,1\n';
  const csvData = Buffer.from(header + '\n' + row.trimEnd() + suffix + '\n', 'utf8');
  const manifestObj = {
    version: 1,
    sessionId,
    fileName: csvName,
    size: csvData.length,
    sampleCount: 1,
    sha256: crypto.createHash('sha256').update(csvData).digest('hex')
  };
  const manifestJson = JSON.stringify(manifestObj);
  const manifestName = `${sessionId}.ready.json`;
  const deviceId = 'gvfs:mtp://Mock_Android_Phone/';
  const csvEntryId = `${deviceId}Internal shared storage/Download/ApexDrive/Telemetry/${csvName}`;
  const manifestEntryId = `${deviceId}Internal shared storage/Download/ApexDrive/Telemetry/${manifestName}`;

  const script = [
    `#!${process.execPath}`,
    'const [cmd, dev, entry] = process.argv.slice(2);',
    `const devId = ${JSON.stringify(deviceId)};`,
    `const csvId = ${JSON.stringify(csvEntryId)};`,
    `const manId = ${JSON.stringify(manifestEntryId)};`,
    `const csvName = ${JSON.stringify(csvName)};`,
    `const manName = ${JSON.stringify(manifestName)};`,
    `const csvB64 = ${JSON.stringify(csvData.toString('base64'))};`,
    `const manStr = ${JSON.stringify(manifestJson)};`,
    'if (cmd === "devices") process.stdout.write(JSON.stringify([{ id: devId, name: "Mock Android", size: 0 }]));',
    'else if (cmd === "list" && dev === devId) process.stdout.write(JSON.stringify([{ id: manId, name: manName, size: manStr.length }, { id: csvId, name: csvName, size: Buffer.from(csvB64, "base64").length }]));',
    'else if (cmd === "read" && dev === devId && entry === manId) process.stdout.write(manStr);',
    'else if (cmd === "read" && dev === devId && entry === csvId) process.stdout.write(Buffer.from(csvB64, "base64"));',
    'else { process.stderr.write("Phone storage is unavailable."); process.exit(1); }'
  ].join('\n');
  await fsp.writeFile(helper, script, { mode: 0o755 });

  try {
    const transport = new WpdTransport(helper);
    const devices = await transport.devices();
    const res1 = await sync({ transport, device: devices[0], folder: dest });
    assert.equal(res1.added, 1);
    assert.deepEqual(res1.errors, []);
    assert.deepEqual(res1.conflicts, []);
    assert.equal(await hash(path.join(dest, csvName)), manifestObj.sha256);

    const res2 = await sync({ transport, device: devices[0], folder: dest });
    assert.equal(res2.added, 0);
    assert.equal(res2.present, 1);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
