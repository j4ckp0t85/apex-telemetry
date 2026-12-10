const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseCSV, buildSession, prepareChartRows, nearestSample, osfRidingModeLabel, decodeOsfFlags, formatOsfFlags, hasExtendedTelemetry, summarizeExtendedTelemetry } = require('../src/telemetry-data');
const { buildRouteModel, distanceMeters } = require('../src/gps-route');
const { projectSegmentPoints, pointAtDistance, computeRouteArrows } = require('../src/route-arrows');

function session(fixes, id = 0) {
  return buildSession({ name: `synthetic-${id}.csv`, content:
    'Timestamp_ISO,Timestamp_UnixMs,Elapsed_Sec,Battery_Pct,GPS_Latitude,GPS_Longitude\n' +
    fixes.map(([seconds, lat, lng]) => `${new Date(seconds * 1000).toISOString()},${seconds * 1000},${seconds},100,${lat ?? 'null'},${lng ?? 'null'}`).join('\n') }, id);
}

test('legacy GPS-free CSVs keep every telemetry row and mark coordinates missing', () => {
  const rows = parseCSV('\uFEFFTimestamp_ISO,Timestamp_UnixMs,Speed_kmh\r\n2026-01-01T00:00:00Z,1,12');
  assert.equal(rows[0].Speed_kmh, 12);
  assert.equal(rows[0].GPS_Latitude, null);
  assert.equal(rows[0].GPS_Longitude, null);
});

test('power provenance remains text while age and power remain numeric', () => {
  const header = 'Timestamp_ISO,Timestamp_UnixMs,Motor_Watts,GPS_Latitude,GPS_Longitude,Motor_Power_Source,Motor_Power_Age_ms';
  const rows = parseCSV(header + '\n' +
    '2026-01-01T00:00:00Z,1,251,46.1,11.2,controller_electrical,0\n' +
    '2026-01-01T00:00:01Z,2,0,null,null,unavailable,3001\n' +
    '2026-01-01T00:00:02Z,3,150,null,null,estimated,-1');
  assert.deepEqual(rows.map(row => row.Motor_Power_Source), ['controller_electrical', 'unavailable', 'estimated']);
  assert.deepEqual(rows.map(row => row.Motor_Power_Age_ms), [0, 3001, -1]);
  assert.deepEqual(rows.map(row => row.Motor_Watts), [251, 0, 150]);
  assert.equal(rows[0].GPS_Latitude, 46.1);
  assert.equal(rows[1].GPS_Latitude, null);
  const legacy = parseCSV('Timestamp_ISO,Timestamp_UnixMs,Motor_Watts\n2026-01-01T00:00:00Z,1,42')[0];
  assert.equal(legacy.Motor_Watts, 42);
  assert.equal(legacy.Motor_Power_Source, undefined);
});

test('blank, null, partial, nonfinite and out-of-range pairs are missing; zero is valid', () => {
  for (const [lat, lng] of [['', ''], ['null', 'NULL'], ['45', ''], ['null', '13'], ['NaN', '13'], ['Infinity', '13'], ['91', '13'], ['45', '-181']]) {
    const row = session([[0, lat, lng]]).rows[0];
    assert.equal(row.GPS_Latitude, null, `${lat},${lng}`);
    assert.equal(row.GPS_Longitude, null);
  }
  assert.equal(session([[0, 0, 0]]).rows[0].GPS_Latitude, 0);
  assert.equal(buildRouteModel([session([[0, 0, 0]])]).measured, 1);
});

test('short gaps interpolate by actual time without mutating missing CSV coordinates', () => {
  const ride = session([[0, 46, 11], [1, null, null], [9, null, null], [10, 46.0004, 11]]);
  const route = buildRouteModel([ride]);
  assert.equal(route.segments.length, 1);
  assert.equal(route.estimated, 2);
  assert.equal(route.bridgedGaps, 1);
  assert.ok(Math.abs(route.samples[1].lat - 46.00004) < 1e-8);
  assert.ok(Math.abs(route.samples[2].lat - 46.00036) < 1e-8);
  assert.equal(ride.rows[1].GPS_Latitude, null);
  assert.equal(route.samples[1].kind, 'estimated');
});

test('long-duration, distant, numerous missing fixes and implausible jumps split routes', () => {
  const fixtures = [
    [[0, 46, 11], [1, null, null], [16, 46.0001, 11]],
    [[0, 46, 11], [1, null, null], [10, 46.001, 11]],
    [[0, 46, 11], ...Array.from({ length: 11 }, (_, i) => [i + 1, null, null]), [12, 46.0001, 11]],
    [[0, 46, 11], [31, 46.0001, 11]],
    [[0, 46, 11], [1, 47, 12]]
  ];
  for (const fixes of fixtures) {
    const route = buildRouteModel([session(fixes)]);
    assert.equal(route.segments.length, 2);
    assert.equal(route.estimated, 0);
    assert.equal(route.breaks, 1);
  }
});

test('leading/trailing gaps, all-null sessions and single fixes are never extrapolated', () => {
  const route = buildRouteModel([session([[0, null, null], [1, 46, 11], [2, null, null]]), session([[0, null, null]], 1)]);
  assert.equal(route.segments.length, 1);
  assert.equal(route.segments[0].length, 1);
  assert.equal(route.missing, 3);
  assert.equal(route.sessionsWithoutGPS, 1);
  assert.equal(buildRouteModel([session([[0, null, null]])]).segments.length, 0);
});

test('nearby sessions retain distinct identities and never connect to each other', () => {
  const a = session([[0, 46, 11], [1, 46.0001, 11]], 4);
  const b = session([[0, 46.0001, 11], [1, 46.0002, 11]], 9);
  const rows = prepareChartRows([a, b]);
  const route = buildRouteModel([a, b]);
  assert.equal(route.segments.length, 2);
  assert.equal(new Set(rows.map(row => row.Sample_Id)).size, 4);
  assert.equal(rows[2].Chart_Min, 1 / 60);
  assert.equal(route.segments[1][0].id, '9:0');
});

test('chart lookup uses original samples and real timestamps, including identical times', () => {
  const ride = session(Array.from({ length: 1000 }, (_, i) => [i * i, 46, 11]));
  const rows = prepareChartRows([ride]);
  assert.equal(nearestSample(rows, rows[513].Chart_Min).Sample_Id, '0:513');
  assert.equal(nearestSample(rows, -1).Sample_Id, '0:0');
  assert.equal(nearestSample(rows, Infinity).Sample_Id, '0:999');
  assert.equal(nearestSample([], 0), null);
  assert.equal(nearestSample(prepareChartRows([session([[0, 46, 11], [0, 46, 11]])]), 0).Sample_Id, '0:0');
});

test('repeated short gaps are labeled separately; ambiguous zero-time gaps remain missing', () => {
  const route = buildRouteModel([session([[0, 46, 11], [1, null, null], [2, 46.0001, 11], [3, null, null], [4, 46.0002, 11]])]);
  assert.equal(route.bridgedGaps, 2);
  assert.equal(route.segments.length, 1);
  assert.equal(buildRouteModel([session([[0, 46, 11], [0, null, null], [0, 46, 11]])]).estimated, 0);
});

test('antimeridian gaps interpolate across the short longitude arc', () => {
  const route = buildRouteModel([session([[0, 0, 179.9998], [1, null, null], [2, 0, -179.9998]])]);
  assert.equal(route.estimated, 1);
  assert.ok(Math.abs(route.samples[1].lng) > 179.99);
  assert.ok(distanceMeters(route.samples[0], route.samples[2]) < 50);
});

test('large recordings build without variadic argument overflow', () => {
  const ride = { id: 'large', rows: Array.from({ length: 150000 }, (_, i) => ({ Sample_Id: `large:${i}`, Sample_Index: i,
    Timestamp_UnixMs: i * 1000, GPS_Latitude: null, GPS_Longitude: null })) };
  assert.equal(buildRouteModel([ride]).total, 150000);
});

test('direction arrows place spaced oriented chevrons, skip stationary/short paths, and respect viewport and out-and-back overlap', () => {
  const stationary = projectSegmentPoints([{ x: 10, y: 10 }, { x: 10, y: 10 }], p => p);
  const tiny = projectSegmentPoints([{ x: 0, y: 0 }, { x: 20, y: 0 }], p => p);
  assert.equal(computeRouteArrows([stationary, tiny]).length, 0);

  const straight = projectSegmentPoints([{ x: 0, y: 50 }, { x: 0, y: 50 }, { x: 240, y: 50 }], p => p);
  assert.deepEqual(pointAtDistance(straight, 120), { x: 120, y: 50 });
  const straightArrows = computeRouteArrows([straight]);
  assert.equal(straightArrows.length, 3);
  assert.deepEqual(straightArrows.map(a => Math.round(a.x)), [40, 120, 200]);
  for (const arrow of straightArrows) {
    assert.ok(Math.abs(arrow.ux - 1) < 1e-6 && Math.abs(arrow.uy) < 1e-6);
    assert.equal(arrow.vertices.length, 4);
    assert.ok(arrow.vertices[0].x > arrow.vertices[1].x);
  }

  const culled = computeRouteArrows([straight], { min: { x: 100, y: 0 }, max: { x: 150, y: 100 } });
  assert.deepEqual(culled.map(a => Math.round(a.x)), [120]);

  const outbound = projectSegmentPoints([{ x: 0, y: 0 }, { x: 80, y: 0 }], p => p);
  const sameDirection = projectSegmentPoints([{ x: 0, y: 2 }, { x: 80, y: 2 }], p => p);
  const returnDirection = projectSegmentPoints([{ x: 80, y: 0 }, { x: 0, y: 0 }], p => p);
  assert.equal(computeRouteArrows([outbound, sameDirection]).length, 1);
  const outAndBack = computeRouteArrows([outbound, returnDirection]);
  assert.equal(outAndBack.length, 2);
  assert.ok(outAndBack[0].ux > 0.99 && outAndBack[1].ux < -0.99);
});

test('31-column extended telemetry preserves Extended_Source as string, decodes OSF flags, and ignores unavailable sentinels', () => {
  const header = 'Timestamp_ISO,Timestamp_UnixMs,Elapsed_Sec,Speed_kmh,Motor_Watts,Rider_Watts,Cadence_RPM,Battery_Voltage_V,Battery_Current_A,Extended_Source,Extended_Age_ms,OSF_Riding_Mode,OSF_Flags,PWM_Duty_Pct,Motor_ERPS,Pedal_Torque_Delta,Controller_Wh_Session,Controller_Wh_Total';
  const rows = parseCSV(header + '\n' +
    '2026-12-01T10:00:00Z,1000,0,22.5,240,120,76,48.6,4.9,controller_hardware,120,4,20,62,410,190,-1.0,-1.0\n' +
    '2026-12-01T10:00:02Z,3000,2,24.0,320,140,80,48.2,6.6,controller_hardware,80,4,36,75,450,210,14.5,1450.0\n' +
    '2026-12-01T10:00:06Z,7000,6,0.0,0,0,0,0.0,0.0,unavailable,3200,0,0,0,0,0,-1.0,-1.0');
  assert.equal(hasExtendedTelemetry(rows), true);
  assert.deepEqual(rows.map(r => r.Extended_Source), ['controller_hardware', 'controller_hardware', 'unavailable']);
  assert.equal(osfRidingModeLabel(4), 'eMTB Assist');
  assert.deepEqual(decodeOsfFlags(0x0024), {
    ridingMode: 4, streetMode: false, startupBoost: true, torqueSensorAdv: false, brake: false,
    startupAssist: false, assistWithoutPedal: false, assistWithError: false, fieldWeakening: false,
    walkAssist: false, cruiseAssist: false, assistLevel5: false, socSavedLvc: false
  });
  assert.deepEqual(formatOsfFlags(0x0014), ['Street']);

  const summary = summarizeExtendedTelemetry(rows);
  assert.equal(summary.hardwareSamples, 2);
  assert.equal(summary.unavailableSamples, 1);
  assert.equal(summary.minVoltageV, 48.2);
  assert.equal(summary.peakPwmDutyPct, 75);
  assert.equal(summary.controllerWhSession, 14.5);
  assert.equal(summary.controllerWhTotal, 1450.0);
  assert.equal(summary.dominantOsfModeLabel, 'eMTB Assist');
  assert.deepEqual(summary.activeFlags, ['Street', 'Boost']);

  const legacyRows = parseCSV('Timestamp_ISO,Timestamp_UnixMs,Speed_kmh\n2026-01-01T00:00:00Z,1,15');
  assert.equal(legacyRows[0].Extended_Source, undefined);
  assert.equal(hasExtendedTelemetry(legacyRows), false);
});
