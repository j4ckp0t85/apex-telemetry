// Shared by the renderer and Node tests. GPS and extended controller columns are optional in older recordings.
(function (root) {
  const STRING_COLUMNS = new Set(['Timestamp_ISO', 'Motor_Power_Source', 'Extended_Source']);
  const OSF_RIDING_MODES = Object.freeze({
    1: 'Power Assist',
    2: 'Torque Assist',
    3: 'Cadence Assist',
    4: 'eMTB Assist',
    5: 'Hybrid Assist',
    6: 'Cruise Mode',
    7: 'Walk Assist',
    8: 'Calibration'
  });

  function coordinate(raw, limit) {
    if (raw == null || String(raw).trim() === '' || String(raw).trim().toLowerCase() === 'null') return null;
    const value = Number(raw);
    return Number.isFinite(value) && Math.abs(value) <= limit ? value : null;
  }

  // ApexGo keeps recording GPS without a display and writes 0 in every column it cannot measure, with a fixed
  // power age of 3001 ms. Those zeros are placeholders, not an empty battery; a real 0% never matches all of them.
  function isGpsOnlyRow(row) {
    return row.Motor_Power_Source === 'unavailable' && row.Motor_Power_Age_ms === 3001 &&
      ['Battery_Pct', 'Battery_Voltage_V', 'Motor_Temp_C', 'Controller_Temp_C'].every(key => row[key] === 0);
  }

  function parseCSV(text) {
    const lines = text.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
    if (lines.length < 2) return [];
    const headers = lines[0].split(',').map(value => value.trim());
    return lines.slice(1).map(line => {
      const cells = line.split(',');
      const row = {};
      headers.forEach((header, index) => {
        const raw = (cells[index] || '').trim();
        row[header] = STRING_COLUMNS.has(header)
          ? raw : raw === '' ? NaN : Number(raw);
      });
      // Parse from the original cells: Number('') and Number(null) would invent 0° fixes.
      const lat = coordinate(cells[headers.indexOf('GPS_Latitude')], 90);
      const lng = coordinate(cells[headers.indexOf('GPS_Longitude')], 180);
      row.GPS_Latitude = lat !== null && lng !== null ? lat : null;
      row.GPS_Longitude = lat !== null && lng !== null ? lng : null;
      if (isGpsOnlyRow(row)) {
        row.Gps_Only = true;
        for (const key of ['Battery_Pct', 'Battery_Voltage_V', 'Battery_Current_A', 'Range_Est_km']) row[key] = NaN;
      }
      return row;
    }).filter(row => row.Timestamp_ISO && Number.isFinite(row.Timestamp_UnixMs));
  }

  function buildSession(file, index) {
    const rows = parseCSV(file.content).sort((a, b) => a.Timestamp_UnixMs - b.Timestamp_UnixMs);
    if (!rows.length) return null;
    const id = String(index);
    rows.forEach((row, sampleIndex) => Object.assign(row, {
      Sample_Id: `${id}:${sampleIndex}`, Session_Id: id, Session_Name: file.name, Sample_Index: sampleIndex
    }));
    const first = rows[0], last = rows[rows.length - 1];
    const date = first.Timestamp_ISO.slice(0, 10), time = first.Timestamp_ISO.slice(11, 16);
    return { id, name: file.name, rows, first, last, date, label: `${date} ${time} — ${file.name}` };
  }

  function prepareChartRows(sessions) {
    let offsetMinutes = 0;
    const combined = [];
    for (const session of sessions) {
      for (const row of session.rows) {
        row.Chart_Min = offsetMinutes + (row.Timestamp_UnixMs - session.first.Timestamp_UnixMs) / 60000;
        combined.push(row);
      }
      offsetMinutes += Math.max(0, (session.last.Timestamp_UnixMs - session.first.Timestamp_UnixMs) / 60000);
    }
    return combined;
  }

  // Binary search over original samples, never over downsampled chart vertices.
  function nearestSample(rows, minutes) {
    if (!rows.length) return null;
    let lo = 0, hi = rows.length - 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (rows[mid].Chart_Min < minutes) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 && minutes - rows[lo - 1].Chart_Min <= rows[lo].Chart_Min - minutes ? rows[lo - 1] : rows[lo];
  }

  function sessionDuration(session) {
    if (!session || !session.first || !session.last) return 0;
    const elapsedFirst = Number(session.first.Elapsed_Sec);
    const elapsedLast = Number(session.last.Elapsed_Sec);
    if (Number.isFinite(elapsedFirst) && Number.isFinite(elapsedLast) && elapsedLast >= elapsedFirst) {
      return (elapsedLast - elapsedFirst) / 60;
    }
    const msFirst = Number(session.first.Timestamp_UnixMs);
    const msLast = Number(session.last.Timestamp_UnixMs);
    if (Number.isFinite(msFirst) && Number.isFinite(msLast) && msLast >= msFirst) {
      return (msLast - msFirst) / 60000;
    }
    return 0;
  }

  function durationHoursMinutes(totalMinutes) {
    const safeMinutes = Math.max(0, Math.round(Number(totalMinutes) || 0));
    const hours = Math.floor(safeMinutes / 60);
    const minutes = safeMinutes % 60;
    return { hours, minutes };
  }

  function durationHoursMinutesSeconds(totalMinutes) {
    const totalSeconds = Math.max(0, Math.round((Number(totalMinutes) || 0) * 60));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return { hours, minutes, seconds };
  }

  function sortSessionsDescending(sessions) {
    if (!Array.isArray(sessions)) return [];
    return [...sessions].sort((a, b) => {
      const timeA = a && a.first ? Number(a.first.Timestamp_UnixMs) || 0 : 0;
      const timeB = b && b.first ? Number(b.first.Timestamp_UnixMs) || 0 : 0;
      if (timeB !== timeA) return timeB - timeA;
      const endA = a && a.last ? Number(a.last.Timestamp_UnixMs) || 0 : 0;
      const endB = b && b.last ? Number(b.last.Timestamp_UnixMs) || 0 : 0;
      if (endB !== endA) return endB - endA;
      return String(b?.name || '').localeCompare(String(a?.name || ''));
    });
  }

  function osfRidingModeLabel(mode) {
    const numeric = Number(mode);
    if (!Number.isFinite(numeric)) return '';
    return OSF_RIDING_MODES[Math.trunc(numeric)] || '';
  }

  function decodeOsfFlags(flags) {
    const numeric = Number(flags);
    if (!Number.isFinite(numeric) || numeric < 0) return null;
    const bits = Math.trunc(numeric) >>> 0;
    return {
      ridingMode: bits & 0x0F,
      streetMode: (bits & 0x10) !== 0,
      startupBoost: (bits & 0x20) !== 0,
      torqueSensorAdv: (bits & 0x40) !== 0,
      brake: (bits & 0x80) !== 0,
      startupAssist: (bits & 0x100) !== 0,
      assistWithoutPedal: (bits & 0x200) !== 0,
      assistWithError: (bits & 0x400) !== 0,
      fieldWeakening: (bits & 0x800) !== 0,
      walkAssist: (bits & 0x1000) !== 0,
      cruiseAssist: (bits & 0x2000) !== 0,
      assistLevel5: (bits & 0x4000) !== 0,
      socSavedLvc: (bits & 0x8000) !== 0
    };
  }

  function formatOsfFlags(flags) {
    const decoded = decodeOsfFlags(flags);
    if (!decoded) return [];
    const labels = [];
    if (decoded.streetMode) labels.push('Street');
    if (decoded.startupBoost) labels.push('Boost');
    if (decoded.torqueSensorAdv) labels.push('Torque Adv');
    if (decoded.brake) labels.push('Brake');
    if (decoded.startupAssist) labels.push('Startup Assist');
    if (decoded.assistWithoutPedal) labels.push('No-Pedal');
    if (decoded.assistWithError) labels.push('Err Override');
    if (decoded.fieldWeakening) labels.push('FW');
    if (decoded.walkAssist) labels.push('Walk');
    if (decoded.cruiseAssist) labels.push('Cruise');
    if (decoded.assistLevel5) labels.push('L5');
    if (decoded.socSavedLvc) labels.push('LVC');
    return labels;
  }

  function hasExtendedTelemetry(rows) {
    return Array.isArray(rows) && rows.some(row => typeof row?.Extended_Source === 'string' && row.Extended_Source.length > 0);
  }

  function summarizeExtendedTelemetry(rows) {
    if (!hasExtendedTelemetry(rows)) {
      return { hasExtended: false };
    }
    const extRows = rows.filter(row => typeof row?.Extended_Source === 'string' && row.Extended_Source.length > 0);
    const hwRows = extRows.filter(row => row.Extended_Source === 'controller_hardware');
    const sourceRows = hwRows.length ? hwRows : extRows.filter(row => row.Extended_Source !== 'unavailable');
    const avg = (list, key, predicate = () => true) => {
      let sum = 0; let count = 0;
      for (const item of list) {
        const v = Number(item?.[key]);
        if (Number.isFinite(v) && predicate(v)) { sum += v; count++; }
      }
      return count ? sum / count : null;
    };
    const peak = (list, key, predicate = () => true) => {
      let best = null;
      for (const item of list) {
        const v = Number(item?.[key]);
        if (Number.isFinite(v) && predicate(v) && (best === null || v > best)) best = v;
      }
      return best;
    };
    const min = (list, key, predicate = () => true) => {
      let best = null;
      for (const item of list) {
        const v = Number(item?.[key]);
        if (Number.isFinite(v) && predicate(v) && (best === null || v < best)) best = v;
      }
      return best;
    };
    const modeCounts = new Map();
    let modeTotal = 0;
    for (const row of sourceRows) {
      const m = Number(row.OSF_Riding_Mode);
      if (Number.isFinite(m) && m > 0) {
        const k = Math.trunc(m);
        modeCounts.set(k, (modeCounts.get(k) || 0) + 1);
        modeTotal++;
      }
    }
    const osfModeMix = modeTotal
      ? [...modeCounts.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([mode, count]) => `${osfRidingModeLabel(mode) || `Mode ${mode}`}:${Math.round((count / modeTotal) * 100)}%`)
          .join(' ')
      : '';
    const dominantOsfMode = modeTotal ? [...modeCounts.entries()].sort((a, b) => b[1] - a[1])[0][0] : 0;
    const whBySession = new Map();
    for (const row of sourceRows) {
      const v = Number(row.Controller_Wh_Session);
      if (Number.isFinite(v) && v >= 0) {
        const sid = row.Session_Id !== undefined ? row.Session_Id : '_single';
        whBySession.set(sid, Math.max(whBySession.get(sid) ?? 0, v));
      }
    }
    const whTotValues = sourceRows.map(r => Number(r.Controller_Wh_Total)).filter(v => Number.isFinite(v) && v >= 0);
    let combinedFlags = 0;
    let hasFlags = false;
    for (const row of sourceRows) {
      const f = Number(row.OSF_Flags);
      if (Number.isFinite(f) && f >= 0) {
        combinedFlags |= (Math.trunc(f) >>> 0);
        hasFlags = true;
      }
    }
    return {
      hasExtended: true,
      totalSamples: rows.length,
      hardwareSamples: hwRows.length,
      estimatedSamples: extRows.filter(r => r.Extended_Source === 'estimated').length,
      unavailableSamples: extRows.filter(r => r.Extended_Source === 'unavailable').length,
      avgCadenceRpm: avg(sourceRows, 'Cadence_RPM', v => v > 0),
      peakCadenceRpm: peak(sourceRows, 'Cadence_RPM', v => v >= 0),
      avgRiderWatts: avg(sourceRows, 'Rider_Watts', v => v > 0),
      peakRiderWatts: peak(sourceRows, 'Rider_Watts', v => v >= 0),
      minVoltageV: min(sourceRows, 'Battery_Voltage_V', v => v > 0),
      avgVoltageV: avg(sourceRows, 'Battery_Voltage_V', v => v > 0),
      avgCurrentA: avg(sourceRows, 'Battery_Current_A', v => v > 0),
      peakCurrentA: peak(sourceRows, 'Battery_Current_A', v => v >= 0),
      avgPwmDutyPct: avg(sourceRows, 'PWM_Duty_Pct', v => v > 0),
      peakPwmDutyPct: peak(sourceRows, 'PWM_Duty_Pct', v => v >= 0),
      avgMotorErps: avg(sourceRows, 'Motor_ERPS', v => v > 0),
      peakMotorErps: peak(sourceRows, 'Motor_ERPS', v => v >= 0),
      avgTorqueDelta: avg(sourceRows, 'Pedal_Torque_Delta', v => v > 0),
      peakTorqueDelta: peak(sourceRows, 'Pedal_Torque_Delta', v => v >= 0),
      controllerWhSession: whBySession.size ? [...whBySession.values()].reduce((a, b) => a + b, 0) : null,
      controllerWhTotal: whTotValues.length ? Math.max(...whTotValues) : null,
      dominantOsfMode,
      dominantOsfModeLabel: osfRidingModeLabel(dominantOsfMode),
      osfModeMix,
      activeFlags: hasFlags ? formatOsfFlags(combinedFlags) : []
    };
  }

  const api = {
    coordinate, parseCSV, buildSession, prepareChartRows, nearestSample, sessionDuration,
    durationHoursMinutes, durationHoursMinutesSeconds, sortSessionsDescending,
    sortSessionsReverseChronological: sortSessionsDescending,
    osfRidingModeLabel, decodeOsfFlags, formatOsfFlags, hasExtendedTelemetry, summarizeExtendedTelemetry
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TelemetryData = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
