const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseCSV, buildSession } = require('../src/telemetry-data');
const { summarizeBatteryUsage, batteryDischargeRows, lastBatteryRow } = require('../src/battery-usage');

const { buildAiPayload } = require('../src/ai-payload');

const session = (...values) => ({ rows: values.map(Battery_Pct => ({ Battery_Pct })) });
const timedSession = (...values) => ({ rows: values.map((Battery_Pct, index) => ({ Battery_Pct, Timestamp_UnixMs: index * 60000 })) });

test('discharge chart requires a valid drop of at least 5 pp and positive time', () => {
  assert.equal(batteryDischargeRows(timedSession(100, 96)), null);
  assert.equal(batteryDischargeRows(timedSession(50, 50)), null);
  assert.equal(batteryDischargeRows(timedSession(100, 90, 95)), null);
  assert.equal(batteryDischargeRows(timedSession(100, NaN)), null);
  assert.equal(batteryDischargeRows(session(100, 90)), null);
  assert.equal(batteryDischargeRows({ rows: [{ Battery_Pct: 100, Timestamp_UnixMs: 1 }, { Battery_Pct: 90, Timestamp_UnixMs: 1 }] }), null);
  assert.deepEqual(batteryDischargeRows(timedSession(100, 95)).map(row => row.Battery_Pct), [100, 95]);
});

test('discharge chart preserves percentage readings, every change and actual irregular time', () => {
  const source = timedSession(100, 100, 95, 95, 83);
  source.rows[4].Timestamp_UnixMs = 600000;
  const rows = batteryDischargeRows(source);
  assert.deepEqual(rows.map(row => row.Battery_Pct), [100, 95, 83]);
  assert.deepEqual(rows.map(row => row.Chart_Min), [0, 2, 10]);
  assert.equal(source.rows[0].Chart_Min, undefined);
});

test('charging between sessions cannot cancel usage, and totals can exceed 100 pp', () => {
  const result = summarizeBatteryUsage([session(100, 70, 20), session(100, 50, 10)]);
  assert.equal(result.used, 170);
  assert.equal(result.included, 2);
});

test('within-session charging and gauge rebounds are excluded even with a net drop', () => {
  const result = summarizeBatteryUsage([session(90, 50, 80, 40), session(80, 79, 80, 79), session(50, 42)]);
  assert.equal(result.used, 8);
  assert.equal(result.increases, 2);
  assert.equal(result.included, 1);
});

test('invalid and insufficient data are unavailable, never artificial zero consumption', () => {
  const result = summarizeBatteryUsage([
    session(), session(50), session(90, NaN), session(100, undefined, 80),
    session(90, null), session(101, 80), session(50, -1), session(90, Infinity)
  ]);
  assert.equal(result.used, null);
  assert.equal(result.invalid, 8);
  assert.equal(summarizeBatteryUsage([session(42, 50)]).used, null);
  assert.equal(summarizeBatteryUsage([]).used, null);
});

test('zero charge and unchanged readings are valid; decimal precision is preserved', () => {
  assert.equal(summarizeBatteryUsage([session(50, 50)]).used, 0);
  assert.equal(summarizeBatteryUsage([session(12.5, 0)]).used, 12.5);
});

test('CSV blanks stay missing instead of becoming a false zero battery level', () => {
  const rows = parseCSV('Timestamp_ISO,Timestamp_UnixMs,Battery_Pct\n2026-09-27T10:00:00Z,1,90\n2026-09-27T10:00:01Z,2,');
  assert.equal(Number.isNaN(rows[1].Battery_Pct), true);
  assert.equal(summarizeBatteryUsage([{ rows }]).used, null);
});

// One row per minute. 'gps' is a row as ApexGo writes it while no display is connected.
function apexGoSession(...values) {
  const header = 'Timestamp_ISO,Timestamp_UnixMs,Elapsed_Sec,Speed_kmh,Motor_Watts,Motor_Temp_C,Controller_Temp_C,Battery_Pct,' +
    'Battery_Voltage_V,Battery_Current_A,Range_Est_km,Distance_km,Assist_Level,Motor_Power_Source,Motor_Power_Age_ms';
  const lines = values.map((value, index) => {
    const start = `2026-11-29T12:${String(index).padStart(2, '0')}:00Z,${Date.parse('2026-11-29T12:00:00Z') + index * 60000},${index * 60},20.0,`;
    return start + (value === 'gps' ? `0,0,0,0,0.00,0.00,0.0,${index},0,unavailable,3001`
      : `200,35,31,${value},48.00,4.10,40.0,${index},2,controller_electrical,120`);
  });
  return buildSession({ name: 'telemetry_session_apexgo.csv', content: [header, ...lines].join('\n') }, 0);
}

test('GPS-only rows are not an empty battery before, during or after the ride', () => {
  for (const values of [['gps', 'gps', 88, 82], [88, 'gps', 82], [88, 82, 'gps', 'gps']]) {
    const ride = apexGoSession(...values);
    assert.deepEqual(summarizeBatteryUsage([ride]), { used: 6, included: 1, increases: 0, invalid: 0, total: 1 }, values.join());
    assert.equal(lastBatteryRow(ride).Battery_Pct, 82);
    assert.equal(lastBatteryRow(ride).Range_Est_km, 40);
    // The rows themselves stay: they carry time, distance, speed and GPS.
    assert.equal(ride.rows.length, values.length);
    assert.equal(ride.last.Distance_km, values.length - 1);
  }
});

test('discharge chart skips GPS-only rows but keeps time from the start of the ride', () => {
  const rows = batteryDischargeRows(apexGoSession('gps', 'gps', 88, 82, 'gps'));
  assert.deepEqual(rows.map(row => [row.Chart_Min, row.Battery_Pct]), [[2, 88], [3, 82]]);
});

test('a session with only GPS rows has no battery reading at all', () => {
  const ride = apexGoSession('gps', 'gps', 'gps');
  assert.equal(summarizeBatteryUsage([ride]).used, null);
  assert.equal(summarizeBatteryUsage([ride]).invalid, 1);
  assert.equal(batteryDischargeRows(ride), null);
  assert.equal(lastBatteryRow(ride).Battery_Pct, undefined);
});

test('a genuine 0% and a damaged recording are not mistaken for GPS-only rows', () => {
  assert.equal(summarizeBatteryUsage([apexGoSession(5, 0)]).used, 5);
  // Display connected and battery empty, but the controller power sample has just expired.
  const [stale] = parseCSV('Timestamp_ISO,Timestamp_UnixMs,Motor_Temp_C,Controller_Temp_C,Battery_Pct,Battery_Voltage_V,' +
    'Motor_Power_Source,Motor_Power_Age_ms\n2026-11-29T12:00:00Z,1,28,24,0,40.30,unavailable,3001');
  assert.equal(stale.Gps_Only, undefined);
  assert.equal(stale.Battery_Pct, 0);
  assert.equal(summarizeBatteryUsage([apexGoSession(88, '', 82)]).invalid, 1);
});

test('AI payload reports the last real charge and leaves GPS-only battery cells empty', () => {
  const csv = buildAiPayload({ sessions: [apexGoSession(88, 82, 'gps')], mode: 'session', includeGps: false }).csv;
  const table = marker => {
    const lines = csv.slice(csv.indexOf(marker)).split('\n').slice(1);
    const headers = lines[0].split(',');
    return lines.slice(1).map(line => Object.fromEntries(line.split(',').map((cell, index) => [headers[index], cell])));
  };
  const summary = table('# Session Summary CSV')[0];
  assert.equal(summary.Battery_Drop_pp, '6');
  assert.equal(summary.Remaining_Battery_Pct, '82');
  assert.equal(summary.Range_Est_km, '40');
  const samples = csv.split('\n').filter(line => /^2026-11-29T12:0\d:00Z,/.test(line));
  const columns = csv.split('\n').find(line => line.startsWith('Timestamp_ISO,')).split(',');
  assert.deepEqual(samples.map(line => line.split(',')[columns.indexOf('Battery_Pct')]), ['88', '82', '']);
});
