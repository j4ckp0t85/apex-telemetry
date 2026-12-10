const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { sync, manifest, HEADER, EXTENDED_HEADER, hash } = require('../lib/sync-engine');

const row = '2026-09-16T10:00:00.000Z,1789552800000,1.0,20.0,12.4,300,100,70,35,31,90,52.00,5.77,15.00,56.0,0.010,2,1\n';
function fixture(overrides = {}) {
  const sessionId = crypto.randomUUID();
  const data = Buffer.from(HEADER + '\n' + row);
  const info = { version: 1, sessionId, fileName: `telemetry_session_20260916T100000000Z_${sessionId}.csv`,
    size: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex'), sampleCount: 1, ...overrides };
  return { info, data };
}
function phone(items) {
  const device = { id: 'test-phone', name: 'Test phone' };
  let connected = true;
  const transport = {
    devices: async () => connected ? [device] : [],
    list: async () => items.flatMap(({ info }) => [{ id: info.sessionId, name: `${info.sessionId}.ready.json` }, { id: info.fileName, name: info.fileName, size: info.size }]),
    readSmall: async (_, entry) => JSON.stringify(items.find(item => item.info.sessionId === entry.id).info),
    read: async (_, entry, sink, signal) => pipeline(Readable.from([items.find(item => item.info.fileName === entry.id).data]), sink, { signal }),
    disconnect: () => { connected = false; }
  };
  return { transport, device };
}
async function destination() { return fs.mkdtemp(path.join(os.tmpdir(), 'apex-sync-test-')); }

test('copies verified sessions and is idempotent without deleting source or target files', async () => {
  const item = fixture(); const context = phone([item]); const folder = await destination();
  await fs.writeFile(path.join(folder, 'keep.txt'), 'untouched');
  const first = await sync({ ...context, folder });
  assert.equal(first.added, 1); assert.deepEqual(first.errors, []);
  const target = path.join(folder, item.info.fileName);
  const before = await fs.stat(target);
  const second = await sync({ ...context, folder });
  assert.equal(second.added, 0); assert.equal(second.present, 1);
  assert.equal((await fs.stat(target)).mtimeMs, before.mtimeMs);
  assert.equal(await fs.readFile(path.join(folder, 'keep.txt'), 'utf8'), 'untouched');
  assert.equal(await hash(target), item.info.sha256);
  assert.equal((await context.transport.list()).length, 2);
});

test('retains a conflicting existing CSV without replacing it', async () => {
  const item = fixture(); const folder = await destination();
  await fs.writeFile(path.join(folder, item.info.fileName), 'existing data');
  const result = await sync({ ...phone([item]), folder });
  assert.equal(result.added, 0); assert.equal(result.conflicts.length, 1);
  assert.equal(await fs.readFile(path.join(folder, item.info.fileName), 'utf8'), 'existing data');
});

test('GPS CSVs with recorded, null and empty coordinates sync alongside legacy CSVs', async () => {
  const items = [fixture(), ...['46.1,11.2', 'null,null', ',', '46.1,null'].map(gps => {
    const item = fixture();
    item.data = Buffer.from(HEADER + ',GPS_Latitude,GPS_Longitude\n' + row.trimEnd() + ',' + gps + '\n');
    item.info.size = item.data.length;
    item.info.sha256 = crypto.createHash('sha256').update(item.data).digest('hex');
    return item;
  })];
  const folder = await destination();
  const result = await sync({ ...phone(items), folder });
  assert.deepEqual(result.errors, []);
  assert.equal(result.added, items.length);
  for (const item of items) assert.equal(await hash(path.join(folder, item.info.fileName)), item.info.sha256);
  assert.equal((await sync({ ...phone(items), folder })).present, items.length);
});

test('GPS sync rejects corrupt coordinate tokens and mismatched column counts', async () => {
  for (const gps of ['NaN,11', '91,11', '46,181', '46']) {
    const item = fixture();
    item.data = Buffer.from(HEADER + ',GPS_Latitude,GPS_Longitude\n' + row.trimEnd() + ',' + gps + '\n');
    item.info.size = item.data.length;
    item.info.sha256 = crypto.createHash('sha256').update(item.data).digest('hex');
    const result = await sync({ ...phone([item]), folder: await destination() });
    assert.equal(result.added, 0);
    assert.equal(result.errors.length, 1);
  }
});

test('power provenance CSVs sync alongside legacy and GPS recordings', async () => {
  const items = [fixture(), ...['estimated,-1', 'controller_electrical,0', 'unavailable,3001'].map(power => {
    const item = fixture();
    item.data = Buffer.from(HEADER + ',GPS_Latitude,GPS_Longitude,Motor_Power_Source,Motor_Power_Age_ms\n' + row.trimEnd() + ',null,null,' + power + '\n');
    item.info.size = item.data.length;
    item.info.sha256 = crypto.createHash('sha256').update(item.data).digest('hex');
    return item;
  })];
  const gps = fixture();
  gps.data = Buffer.from(HEADER + ',GPS_Latitude,GPS_Longitude\n' + row.trimEnd() + ',46.1,11.2\n');
  gps.info.size = gps.data.length;
  gps.info.sha256 = crypto.createHash('sha256').update(gps.data).digest('hex');
  items.push(gps);
  const folder = await destination();
  const result = await sync({ ...phone(items), folder });
  assert.deepEqual(result.errors, []);
  assert.equal(result.added, items.length);
  for (const item of items) assert.equal(await hash(path.join(folder, item.info.fileName)), item.info.sha256);
  assert.equal((await sync({ ...phone(items), folder })).present, items.length);
});

test('power provenance CSVs reject invalid GPS, source, age and column counts', async () => {
  for (const suffix of ['91,11,estimated,-1', '46,181,estimated,-1', '46,11,unknown,0',
    '46,11,estimated,NaN', '46,11,estimated,-2', '46,11,estimated,1.5', '46,11,estimated',
    '46,11,estimated,0,extra']) {
    const item = fixture();
    item.data = Buffer.from(HEADER + ',GPS_Latitude,GPS_Longitude,Motor_Power_Source,Motor_Power_Age_ms\n' + row.trimEnd() + ',' + suffix + '\n');
    item.info.size = item.data.length;
    item.info.sha256 = crypto.createHash('sha256').update(item.data).digest('hex');
    const result = await sync({ ...phone([item]), folder: await destination() });
    assert.equal(result.added, 0, suffix);
    assert.equal(result.errors.length, 1, suffix);
  }
});

test('interrupted USB transfer leaves no final CSV and a later retry succeeds', async () => {
  const item = fixture(); const context = phone([item]); const folder = await destination();
  context.transport.read = async (_, entry, sink) => {
    sink.write(item.data.subarray(0, 100)); context.transport.disconnect(); throw new Error('USB disconnected');
  };
  const first = await sync({ ...context, folder });
  assert.equal(first.added, 0); assert.equal(first.errors.length, 1);
  assert.equal((await fs.readdir(folder)).some(name => name.endsWith('.csv')), false);
  const staging = path.join(folder, '.apex-sync', item.info.sessionId);
  const retained = await fs.readdir(staging); assert.equal(retained.length, 1);
  const second = await sync({ ...phone([item]), folder });
  assert.equal(second.added, 1);
  assert.ok((await fs.readdir(staging)).includes(retained[0]));
});

test('rejects corrupt content and invalid rows even when the source size is plausible', async () => {
  const item = fixture(); item.data[item.data.length - 3] = 57;
  const folder = await destination();
  const result = await sync({ ...phone([item]), folder });
  assert.equal(result.added, 0); assert.equal(result.errors.length, 1);
  assert.equal((await fs.readdir(folder)).some(name => name.endsWith('.csv')), false);
});

test('a competing destination created at commit is never overwritten', async () => {
  const item = fixture(); const folder = await destination(); const context = phone([item]);
  const read = context.transport.read;
  context.transport.read = async (...args) => {
    await fs.writeFile(path.join(folder, item.info.fileName), 'created by another process');
    return read(...args);
  };
  const result = await sync({ ...context, folder });
  assert.equal(result.added, 0); assert.equal(result.conflicts.length, 1);
  assert.equal(await fs.readFile(path.join(folder, item.info.fileName), 'utf8'), 'created by another process');
});

test('reuses a complete staging file after a crash before publication', async () => {
  const item = fixture(); const folder = await destination(); const context = phone([item]);
  const stage = path.join(folder, '.apex-sync', item.info.sessionId);
  await fs.mkdir(stage, { recursive: true }); await fs.writeFile(path.join(stage, 'saved.partial'), item.data);
  context.transport.read = async () => { throw new Error('should reuse verified staging'); };
  const result = await sync({ ...context, folder });
  assert.equal(result.added, 1); assert.deepEqual(result.errors, []);
});

test('requires a ready marker and never imports active CSV files', async () => {
  const item = fixture(); const context = phone([item]);
  context.transport.list = async () => [{ id: 'active', name: item.info.fileName }];
  const result = await sync({ ...context, folder: await destination() });
  assert.equal(result.added, 0); assert.equal(result.pending, 1);
});

test('rejects a disconnected phone before copying', async () => {
  const context = phone([fixture()]); context.transport.disconnect();
  const result = await sync({ ...context, folder: await destination() });
  assert.equal(result.added, 0); assert.match(result.errors[0], /no longer connected/);
});

test('cancellation preserves successful files and reports cancellation', async () => {
  const context = phone([fixture()]); const controller = new AbortController(); controller.abort();
  const result = await sync({ ...context, folder: await destination(), signal: controller.signal });
  assert.equal(result.cancelled, true); assert.equal(result.added, 0);
});

test('manifest rejects path traversal and unsupported versions', () => {
  const { info } = fixture();
  for (const changes of [{ fileName: '../escape.csv' }, { version: 2 }, { size: -1 }, { sessionId: '../bad' }]) {
    assert.throws(() => manifest(JSON.stringify({ ...info, ...changes }), `${info.sessionId}.ready.json`));
  }
});

test('empty connection sessions remain valid, distinct files', async () => {
  const a = fixture(); const b = fixture();
  for (const item of [a, b]) {
    item.data = Buffer.from(HEADER + '\n'); item.info.size = item.data.length;
    item.info.sampleCount = 0; item.info.sha256 = crypto.createHash('sha256').update(item.data).digest('hex');
  }
  const result = await sync({ ...phone([a, b]), folder: await destination() });
  assert.equal(result.added, 2); assert.deepEqual(result.errors, []);
});

test('extended 31-column CSVs sync alongside legacy, GPS and power provenance recordings', async () => {
  const items = [
    fixture(),
    ...[
      'estimated,-1,estimated,-1,0,0,0,0,0,-1.0,-1.0',
      'controller_electrical,0,controller_hardware,250,4,532,68,420,185,12.4,1450.2',
      'unavailable,3001,unavailable,3500,0,0,0,0,0,-1.0,-1.0'
    ].map(ext => {
      const item = fixture();
      item.data = Buffer.from(EXTENDED_HEADER + '\n' + row.trimEnd() + ',46.1,11.2,' + ext + '\n');
      item.info.size = item.data.length;
      item.info.sha256 = crypto.createHash('sha256').update(item.data).digest('hex');
      return item;
    })
  ];
  const folder = await destination();
  const result = await sync({ ...phone(items), folder });
  assert.deepEqual(result.errors, []);
  assert.equal(result.added, items.length);
  for (const item of items) assert.equal(await hash(path.join(folder, item.info.fileName)), item.info.sha256);
  assert.equal((await sync({ ...phone(items), folder })).present, items.length);
});

test('extended 31-column CSVs reject invalid provenance-age combos, negative ints, Wh < -1 and wrong column count', async () => {
  for (const ext of [
    'estimated,-1,estimated,0,0,0,0,0,0,-1.0,-1.0',
    'controller_electrical,0,controller_hardware,3001,4,0,50,300,100,0.0,0.0',
    'unavailable,3001,unavailable,3000,0,0,0,0,0,-1.0,-1.0',
    'controller_electrical,0,controller_hardware,100,-1,0,50,300,100,0.0,0.0',
    'controller_electrical,0,controller_hardware,100,4,0,50,300,100,-1.1,0.0',
    'controller_electrical,0,controller_hardware,100,4,0,50,300,100,0.0'
  ]) {
    const item = fixture();
    item.data = Buffer.from(EXTENDED_HEADER + '\n' + row.trimEnd() + ',null,null,' + ext + '\n');
    item.info.size = item.data.length;
    item.info.sha256 = crypto.createHash('sha256').update(item.data).digest('hex');
    const result = await sync({ ...phone([item]), folder: await destination() });
    assert.equal(result.added, 0, ext);
    assert.equal(result.errors.length, 1, ext);
  }
});
