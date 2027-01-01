// Shared by the renderer, main-process backend and Node unit tests.
(function (root) {
  const isNode = typeof module !== 'undefined' && module.exports;
  const telemetryApi = isNode ? require('./telemetry-data') : root.TelemetryData;
  const batteryApi = isNode ? require('./battery-usage') : { summarizeBatteryUsage: root.summarizeBatteryUsage, lastBatteryRow: root.lastBatteryRow };

  const DEFAULT_MAX_ROWS = 80;
  const DEFAULT_MAX_BYTES = 14000;

  function escapeHTML(value) {
    return String(value ?? '').replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[ch]);
  }

  function csvCell(value) {
    if (value === null || value === undefined) return '';
    const text = String(value);
    if (/[",\r\n]/.test(text)) return '"' + text.replace(/"/g, '""') + '"';
    return text;
  }

  function formatNum(value, digits = 1) {
    return Number.isFinite(value) ? Number(value.toFixed(digits)).toString() : '';
  }

  function hasValidGps(row) {
    return row && Number.isFinite(row.GPS_Latitude) && Math.abs(row.GPS_Latitude) <= 90 &&
      Number.isFinite(row.GPS_Longitude) && Math.abs(row.GPS_Longitude) <= 180;
  }

  function averageFinite(values, predicate = () => true) {
    let sum = 0;
    let count = 0;
    for (const value of values) {
      if (Number.isFinite(value) && predicate(value)) {
        sum += value;
        count++;
      }
    }
    return count ? sum / count : null;
  }

  function maxFinite(values) {
    let best = null;
    for (const value of values) {
      if (Number.isFinite(value) && (best === null || value > best)) best = value;
    }
    return best;
  }

  function sessionDistanceKm(session) {
    const distances = (session?.rows || []).map(row => Number(row.Distance_km)).filter(Number.isFinite);
    return distances.length ? Math.max(0, Math.max(...distances) - Math.min(...distances)) : 0;
  }

  function assistMixSummary(rows) {
    const counts = new Map();
    let total = 0;
    for (const row of rows) {
      if (Number.isFinite(row.Assist_Level)) {
        const level = String(Math.round(row.Assist_Level));
        counts.set(level, (counts.get(level) || 0) + 1);
        total++;
      }
    }
    if (!total) return '';
    return [...counts.entries()]
      .sort((a, b) => Number(a[0]) - Number(b[0]))
      .map(([level, count]) => `L${level}:${Math.round((count / total) * 100)}%`)
      .join(' ');
  }

  function summarizeSession(session, includeGps = true) {
    const rows = Array.isArray(session?.rows) ? session.rows : [];
    const durationMin = telemetryApi?.sessionDuration ? telemetryApi.sessionDuration(session) : 0;
    const distanceKm = sessionDistanceKm(session);
    const movingAvgSpeed = averageFinite(rows.map(r => r.Speed_kmh), v => v > 2);
    const topSpeed = maxFinite(rows.map(r => r.Speed_kmh));
    const avgMotorWatts = averageFinite(rows.map(r => r.Motor_Watts), v => v > 0);
    const peakMotorWatts = maxFinite(rows.map(r => r.Motor_Watts));
    const avgRiderWatts = averageFinite(rows.map(r => r.Rider_Watts), v => v > 0);
    const avgCadence = averageFinite(rows.map(r => r.Cadence_RPM), v => v > 0);
    const peakMotorTemp = maxFinite(rows.map(r => r.Motor_Temp_C));
    const peakControllerTemp = maxFinite(rows.map(r => r.Controller_Temp_C));
    const battery = batteryApi?.summarizeBatteryUsage
      ? batteryApi.summarizeBatteryUsage([session])
      : { used: null, included: 0, increases: 0, invalid: 1 };
    const batteryStatus = battery.included === 1
      ? 'ok'
      : battery.increases > 0
        ? 'excluded_charge_increase'
        : 'unavailable';
    const last = session?.last || rows[rows.length - 1] || {};
    const lastBattery = rows.length && batteryApi?.lastBatteryRow ? batteryApi.lastBatteryRow({ rows }) : last;
    const remainingPct = Number.isFinite(lastBattery.Battery_Pct) && lastBattery.Battery_Pct >= 0 && lastBattery.Battery_Pct <= 100
      ? lastBattery.Battery_Pct
      : null;
    const gpsRows = rows.filter(hasValidGps);
    const firstGps = gpsRows[0] || null;
    const hasPowerProvenance = rows.some(r => typeof r.Motor_Power_Source === 'string' && r.Motor_Power_Source.length > 0);
    const ext = telemetryApi?.summarizeExtendedTelemetry ? telemetryApi.summarizeExtendedTelemetry(rows) : { hasExtended: false };
    return {
      name: session?.name || 'session.csv',
      date: session?.date || String(session?.first?.Timestamp_ISO || '').slice(0, 10),
      startIso: session?.first?.Timestamp_ISO || '',
      endIso: last.Timestamp_ISO || '',
      sampleCount: rows.length,
      durationMin,
      distanceKm,
      movingAvgSpeed,
      topSpeed,
      avgMotorWatts,
      peakMotorWatts,
      avgRiderWatts,
      avgCadence,
      peakMotorTemp,
      peakControllerTemp,
      batteryDropPp: battery.used,
      batteryStatus,
      remainingPct,
      rangeEstKm: Number.isFinite(lastBattery.Range_Est_km) ? lastBattery.Range_Est_km : null,
      assistMix: assistMixSummary(rows),
      gpsSamples: gpsRows.length,
      startLat: includeGps && firstGps ? firstGps.GPS_Latitude : null,
      startLng: includeGps && firstGps ? firstGps.GPS_Longitude : null,
      hasPowerProvenance,
      hasExtendedTelemetry: Boolean(ext.hasExtended),
      extendedSourceSummary: ext.hasExtended ? (ext.hardwareSamples > 0 ? 'controller_hardware' : ext.estimatedSamples > 0 ? 'estimated' : 'unavailable') : '',
      osfModeMix: ext.osfModeMix || '',
      avgPwmDutyPct: ext.avgPwmDutyPct ?? null,
      peakPwmDutyPct: ext.peakPwmDutyPct ?? null,
      avgMotorErps: ext.avgMotorErps ?? null,
      avgTorqueDelta: ext.avgTorqueDelta ?? null,
      controllerWhSession: ext.controllerWhSession ?? null
    };
  }

  function pickRepresentativeIndices(rows, maxRows) {
    const count = rows.length;
    if (count <= maxRows) return rows.map((_, index) => index);
    const selected = new Set([0, count - 1]);
    const extremaExtractors = [
      row => row.Speed_kmh,
      row => row.Motor_Watts,
      row => row.Motor_Temp_C,
      row => row.Controller_Temp_C
    ];
    for (const extract of extremaExtractors) {
      let bestIndex = -1;
      let bestValue = -Infinity;
      for (let i = 0; i < count; i++) {
        const val = extract(rows[i]);
        if (Number.isFinite(val) && val > bestValue) {
          bestValue = val;
          bestIndex = i;
        }
      }
      if (bestIndex >= 0 && selected.size < maxRows) selected.add(bestIndex);
    }
    const remaining = Math.max(0, maxRows - selected.size);
    if (remaining > 0) {
      for (let slot = 1; slot <= remaining; slot++) {
        const index = Math.round((slot / (remaining + 1)) * (count - 1));
        selected.add(index);
      }
    }
    return [...selected].sort((a, b) => a - b);
  }

  function formatSampleCell(row, col) {
    const val = row[col];
    switch (col) {
      case 'Timestamp_ISO':
      case 'Motor_Power_Source':
      case 'Extended_Source':
        return csvCell(val || '');
      case 'OSF_Riding_Mode':
        return Number.isFinite(val) && val > 0
          ? csvCell(telemetryApi?.osfRidingModeLabel ? (telemetryApi.osfRidingModeLabel(val) || formatNum(val, 0)) : formatNum(val, 0))
          : '';
      case 'GPS_Latitude':
      case 'GPS_Longitude':
        return Number.isFinite(val) ? formatNum(val, 6) : '';
      case 'Distance_km':
      case 'Battery_Voltage_V':
      case 'Battery_Current_A':
      case 'Efficiency_Wh_km':
        return formatNum(val, 2);
      case 'Elapsed_Sec':
      case 'Speed_kmh':
      case 'Range_Est_km':
        return formatNum(val, 1);
      case 'Controller_Wh_Session':
      case 'Controller_Wh_Total':
        return Number.isFinite(val) && val >= 0 ? formatNum(val, 1) : '';
      case 'Motor_Watts':
      case 'Rider_Watts':
      case 'Cadence_RPM':
      case 'Motor_Temp_C':
      case 'Controller_Temp_C':
      case 'Battery_Pct':
      case 'Assist_Level':
        return formatNum(val, 0);
      case 'OSF_Flags':
      case 'PWM_Duty_Pct':
      case 'Motor_ERPS':
      case 'Pedal_Torque_Delta':
        return Number.isFinite(val) && val >= 0 ? formatNum(val, 0) : '';
      default:
        return csvCell(val ?? '');
    }
  }

  function buildSingleSessionCsv(session, { includeGps, maxRows, maxBytes }) {
    const summary = summarizeSession(session, includeGps);
    const summaryHeaders = [
      'Session_Name', 'Date', 'Start_ISO', 'Samples', 'Duration_min', 'Distance_km',
      'Moving_Avg_Speed_kmh', 'Top_Speed_kmh', 'Avg_Motor_W', 'Peak_Motor_W',
      'Avg_Rider_W', 'Avg_Cadence_RPM', 'Peak_Motor_Temp_C', 'Peak_Controller_Temp_C',
      'Battery_Drop_pp', 'Battery_Status', 'Remaining_Battery_Pct', 'Range_Est_km',
      'Assist_Mix', 'GPS_Samples'
    ];
    const summaryRow = [
      csvCell(summary.name), csvCell(summary.date), csvCell(summary.startIso), summary.sampleCount,
      formatNum(summary.durationMin, 1), formatNum(summary.distanceKm, 2),
      formatNum(summary.movingAvgSpeed, 1), formatNum(summary.topSpeed, 1),
      formatNum(summary.avgMotorWatts, 0), formatNum(summary.peakMotorWatts, 0),
      formatNum(summary.avgRiderWatts, 0), formatNum(summary.avgCadence, 0),
      formatNum(summary.peakMotorTemp, 0), formatNum(summary.peakControllerTemp, 0),
      formatNum(summary.batteryDropPp, 1), csvCell(summary.batteryStatus),
      formatNum(summary.remainingPct, 0), formatNum(summary.rangeEstKm, 1),
      csvCell(summary.assistMix), summary.gpsSamples
    ];
    if (summary.hasExtendedTelemetry) {
      summaryHeaders.push('OSF_Mode', 'Avg_PWM_Duty_Pct', 'Peak_PWM_Duty_Pct', 'Avg_Motor_ERPS', 'Avg_Torque_Delta', 'Controller_Wh_Session', 'Extended_Source');
      summaryRow.push(
        csvCell(summary.osfModeMix),
        formatNum(summary.avgPwmDutyPct, 0),
        formatNum(summary.peakPwmDutyPct, 0),
        formatNum(summary.avgMotorErps, 0),
        formatNum(summary.avgTorqueDelta, 0),
        formatNum(summary.controllerWhSession, 1),
        csvCell(summary.extendedSourceSummary)
      );
    }
    const summaryBlock = `# Session Summary CSV\n${summaryHeaders.join(',')}\n${summaryRow.join(',')}`;

    const rows = session.rows || [];
    const candidateCols = [
      'Timestamp_ISO', 'Elapsed_Sec', 'Speed_kmh', 'Motor_Watts', 'Rider_Watts',
      'Cadence_RPM', 'Motor_Temp_C', 'Controller_Temp_C', 'Battery_Pct',
      'Battery_Voltage_V', 'Battery_Current_A', 'Efficiency_Wh_km', 'Range_Est_km',
      'Distance_km', 'Assist_Level'
    ];
    const activeCols = candidateCols.filter(col =>
      rows.some(r => col === 'Timestamp_ISO' ? Boolean(r[col]) : Number.isFinite(r[col]))
    );
    if (includeGps && summary.gpsSamples > 0) activeCols.push('GPS_Latitude', 'GPS_Longitude');
    if (summary.hasPowerProvenance) activeCols.push('Motor_Power_Source');
    if (summary.hasExtendedTelemetry) {
      for (const col of ['OSF_Riding_Mode', 'PWM_Duty_Pct', 'Motor_ERPS', 'Pedal_Torque_Delta']) {
        if (rows.some(r => Number.isFinite(r[col]) && r[col] >= 0)) activeCols.push(col);
      }
      for (const col of ['Controller_Wh_Session', 'Controller_Wh_Total']) {
        if (rows.some(r => Number.isFinite(r[col]) && r[col] >= 0)) activeCols.push(col);
      }
      activeCols.push('Extended_Source');
    }

    let rowLimit = Math.max(2, Math.min(maxRows, rows.length));
    let csvText = summaryBlock;
    let includedRows = 0;

    while (rowLimit >= 2) {
      const indices = pickRepresentativeIndices(rows, rowLimit);
      const sampleLines = [activeCols.join(',')];
      for (const index of indices) {
        const row = rows[index];
        sampleLines.push(activeCols.map(col => formatSampleCell(row, col)).join(','));
      }
      const candidate = `${summaryBlock}\n\n# Session Samples CSV (${indices.length} of ${rows.length} rows)\n${sampleLines.join('\n')}`;
      if (candidate.length <= maxBytes || rowLimit === 2) {
        csvText = candidate;
        includedRows = indices.length;
        break;
      }
      rowLimit = Math.max(2, Math.floor(rowLimit * 0.7));
    }

    if (csvText.length > maxBytes) {
      csvText = summaryBlock.slice(0, maxBytes);
      includedRows = 0;
    }

    return {
      csv: csvText,
      includedRows,
      hasGps: summary.gpsSamples > 0,
      summary: {
        sessionCount: 1,
        totalSamples: rows.length,
        distanceKm: summary.distanceKm,
        durationMin: summary.durationMin
      }
    };
  }

  function buildAggregateCsv(sessions, { viewMode, includeGps, maxRows, maxBytes }) {
    const summaries = sessions.map(s => summarizeSession(s, includeGps));
    const allRows = sessions.flatMap(s => s.rows || []);
    const totalDistance = summaries.reduce((sum, item) => sum + item.distanceKm, 0);
    const totalDuration = summaries.reduce((sum, item) => sum + item.durationMin, 0);
    const aggBattery = batteryApi?.summarizeBatteryUsage
      ? batteryApi.summarizeBatteryUsage(sessions)
      : { used: null, included: 0, increases: 0, invalid: sessions.length, total: sessions.length };
    const topSpeed = maxFinite(allRows.map(r => r.Speed_kmh));
    const peakMotor = maxFinite(allRows.map(r => r.Motor_Watts));
    const peakTemp = maxFinite([...allRows.map(r => r.Motor_Temp_C), ...allRows.map(r => r.Controller_Temp_C)]);
    const movingAvgSpeed = averageFinite(allRows.map(r => r.Speed_kmh), v => v > 2);
    const avgMotor = averageFinite(allRows.map(r => r.Motor_Watts), v => v > 0);
    const hasGps = summaries.some(item => item.gpsSamples > 0);
    const hasExtended = summaries.some(item => item.hasExtendedTelemetry);

    const overviewHeader = [
      'View_Mode', 'Sessions', 'From_Date', 'To_Date', 'Total_Distance_km', 'Total_Duration_min',
      'Moving_Avg_Speed_kmh', 'Top_Speed_kmh', 'Avg_Motor_W', 'Peak_Motor_W', 'Peak_Temp_C',
      'Battery_Used_pp', 'Battery_Included_Sessions', 'Battery_Excluded_Charge_Increase', 'Battery_Excluded_Invalid'
    ].join(',');
    const overviewRow = [
      csvCell(viewMode),
      sessions.length,
      csvCell(summaries[0]?.date || ''),
      csvCell(summaries[summaries.length - 1]?.date || ''),
      formatNum(totalDistance, 2),
      formatNum(totalDuration, 1),
      formatNum(movingAvgSpeed, 1),
      formatNum(topSpeed, 1),
      formatNum(avgMotor, 0),
      formatNum(peakMotor, 0),
      formatNum(peakTemp, 0),
      formatNum(aggBattery.used, 1),
      aggBattery.included,
      aggBattery.increases,
      aggBattery.invalid
    ].join(',');
    const overviewBlock = `# Aggregate Overview CSV\n${overviewHeader}\n${overviewRow}`;

    const sessionCols = [
      'Session_Name', 'Date', 'Start_ISO', 'Duration_min', 'Distance_km',
      'Moving_Avg_Speed_kmh', 'Top_Speed_kmh', 'Avg_Motor_W', 'Peak_Motor_W',
      'Avg_Rider_W', 'Avg_Cadence_RPM', 'Peak_Motor_Temp_C', 'Peak_Controller_Temp_C',
      'Battery_Drop_pp', 'Battery_Status', 'Assist_Mix', 'GPS_Samples'
    ];
    if (includeGps && hasGps) sessionCols.push('Start_GPS_Lat', 'Start_GPS_Lng');
    if (hasExtended) sessionCols.push('OSF_Mode', 'Avg_PWM_Duty_Pct', 'Avg_Motor_ERPS', 'Avg_Torque_Delta', 'Controller_Wh_Session', 'Extended_Source');

    let rowLimit = Math.max(1, Math.min(maxRows, summaries.length));
    let csvText = overviewBlock;
    let includedRows = 0;

    while (rowLimit >= 1) {
      const indices = pickRepresentativeIndices(summaries, rowLimit);
      const lines = [sessionCols.join(',')];
      for (const index of indices) {
        const s = summaries[index];
        const cells = [
          csvCell(s.name), csvCell(s.date), csvCell(s.startIso),
          formatNum(s.durationMin, 1), formatNum(s.distanceKm, 2),
          formatNum(s.movingAvgSpeed, 1), formatNum(s.topSpeed, 1),
          formatNum(s.avgMotorWatts, 0), formatNum(s.peakMotorWatts, 0),
          formatNum(s.avgRiderWatts, 0), formatNum(s.avgCadence, 0),
          formatNum(s.peakMotorTemp, 0), formatNum(s.peakControllerTemp, 0),
          formatNum(s.batteryDropPp, 1), csvCell(s.batteryStatus),
          csvCell(s.assistMix), s.gpsSamples
        ];
        if (includeGps && hasGps) {
          cells.push(formatNum(s.startLat, 5), formatNum(s.startLng, 5));
        }
        if (hasExtended) {
          cells.push(
            csvCell(s.osfModeMix),
            formatNum(s.avgPwmDutyPct, 0),
            formatNum(s.avgMotorErps, 0),
            formatNum(s.avgTorqueDelta, 0),
            formatNum(s.controllerWhSession, 1),
            csvCell(s.extendedSourceSummary)
          );
        }
        lines.push(cells.join(','));
      }
      const candidate = `${overviewBlock}\n\n# Sessions Summary CSV (${indices.length} of ${summaries.length} sessions)\n${lines.join('\n')}`;
      if (candidate.length <= maxBytes || rowLimit === 1) {
        csvText = candidate;
        includedRows = indices.length;
        break;
      }
      rowLimit = Math.max(1, Math.floor(rowLimit * 0.7));
    }

    if (csvText.length > maxBytes) {
      csvText = overviewBlock.slice(0, maxBytes);
      includedRows = 0;
    }

    return {
      csv: csvText,
      includedRows,
      hasGps,
      summary: {
        sessionCount: sessions.length,
        totalSamples: allRows.length,
        distanceKm: totalDistance,
        durationMin: totalDuration
      }
    };
  }

  function buildAiPayload({ sessions, mode = 'all', includeGps = true, maxRows = DEFAULT_MAX_ROWS, maxBytes = DEFAULT_MAX_BYTES } = {}) {
    if (!Array.isArray(sessions) || sessions.length === 0) return null;
    const normalizedMode = ['all', 'range', 'session', 'example'].includes(mode) ? mode : 'all';
    const isSingle = normalizedMode === 'session' || normalizedMode === 'example';
    const result = isSingle
      ? buildSingleSessionCsv(sessions[0], { includeGps: Boolean(includeGps), maxRows, maxBytes })
      : buildAggregateCsv(sessions, { viewMode: normalizedMode, includeGps: Boolean(includeGps), maxRows, maxBytes });
    return {
      scope: isSingle ? 'session' : 'aggregate',
      viewMode: normalizedMode,
      sessionCount: result.summary.sessionCount,
      totalSamples: result.summary.totalSamples,
      includedRows: result.includedRows,
      hasGps: result.hasGps,
      gpsIncluded: Boolean(includeGps && result.hasGps),
      byteLength: result.csv.length,
      summary: result.summary,
      csv: result.csv
    };
  }

  function composeEvaluationInput({ prompt, payload, contextLabel = '' }) {
    const parts = [String(prompt || '').trim()];
    if (contextLabel) parts.push(`Context: ${contextLabel}`);
    if (payload?.csv) parts.push('```csv\n' + payload.csv + '\n```');
    return parts.filter(Boolean).join('\n\n');
  }

  function extractGpsTracks(sessions, { mode = 'all', maxTracks = 46, maxPointsPerTrack = 120 } = {}) {
    if (!Array.isArray(sessions) || !sessions.length) return [];
    const isSingle = mode === 'session' || mode === 'example';
    const sourceSessions = isSingle ? [sessions[0]] : [...sessions].reverse().slice(0, maxTracks);
    const pointLimit = isSingle ? maxPointsPerTrack : Math.min(40, maxPointsPerTrack);
    const tracks = [];
    for (const session of sourceSessions) {
      const gpsRows = (session?.rows || []).filter(hasValidGps);
      if (!gpsRows.length) continue;
      const indices = pickRepresentativeIndices(gpsRows, pointLimit);
      tracks.push({
        name: session.name || 'session.csv',
        points: indices.map(index => {
          const r = gpsRows[index];
          return {
            lat: r.GPS_Latitude,
            lng: r.GPS_Longitude,
            speedKmh: Number.isFinite(r.Speed_kmh) ? r.Speed_kmh : null,
            motorW: Number.isFinite(r.Motor_Watts) ? r.Motor_Watts : null,
            riderW: Number.isFinite(r.Rider_Watts) ? r.Rider_Watts : null,
            cadence: Number.isFinite(r.Cadence_RPM) ? r.Cadence_RPM : null,
            assist: Number.isFinite(r.Assist_Level) ? r.Assist_Level : null
          };
        })
      });
    }
    return tracks;
  }

  function formatInlineMarkdown(escapedLine) {
    const codeTokens = [];
    let text = escapedLine.replace(/`([^`]+)`/g, (_, code) => {
      const token = `\u0000CODE${codeTokens.length}\u0000`;
      codeTokens.push(`<code>${code}</code>`);
      return token;
    });
    text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    text = text.replace(/(^|[\s(])\*([^*\s][^*]*?)\*(?=[\s.,;:!?)]|$)/g, '$1<em>$2</em>');
    return text.replace(/\u0000CODE(\d+)\u0000/g, (_, index) => codeTokens[Number(index)] || '');
  }

  // Strictly escapes all raw HTML before rendering a minimal safe subset of Markdown.
  function renderSafeMarkdown(markdown) {
    const source = String(markdown ?? '').replace(/\r\n?/g, '\n').trim();
    if (!source) return '';
    const lines = source.split('\n');
    const html = [];
    let listType = null;
    let inCode = false;
    let codeLines = [];

    const closeList = () => {
      if (listType) {
        html.push(`</${listType}>`);
        listType = null;
      }
    };

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (trimmed.startsWith('```')) {
        closeList();
        if (inCode) {
          html.push(`<pre><code>${escapeHTML(codeLines.join('\n'))}</code></pre>`);
          codeLines = [];
          inCode = false;
        } else {
          inCode = true;
        }
        continue;
      }
      if (inCode) {
        codeLines.push(rawLine);
        continue;
      }
      if (!trimmed) {
        closeList();
        continue;
      }
      if (/^[-*_]{3,}$/.test(trimmed)) {
        closeList();
        html.push('<hr>');
        continue;
      }
      const heading = trimmed.match(/^(#{1,4})\s+(.+)$/);
      if (heading) {
        closeList();
        const level = Math.min(4, Math.max(3, heading[1].length + 1));
        html.push(`<h${level}>${formatInlineMarkdown(escapeHTML(heading[2]))}</h${level}>`);
        continue;
      }
      const bullet = trimmed.match(/^[-*•]\s+(.+)$/);
      if (bullet) {
        if (listType !== 'ul') {
          closeList();
          listType = 'ul';
          html.push('<ul>');
        }
        html.push(`<li>${formatInlineMarkdown(escapeHTML(bullet[1]))}</li>`);
        continue;
      }
      const ordered = trimmed.match(/^\d+[.)]\s+(.+)$/);
      if (ordered) {
        if (listType !== 'ol') {
          closeList();
          listType = 'ol';
          html.push('<ol>');
        }
        html.push(`<li>${formatInlineMarkdown(escapeHTML(ordered[1]))}</li>`);
        continue;
      }
      closeList();
      html.push(`<p>${formatInlineMarkdown(escapeHTML(trimmed))}</p>`);
    }

    closeList();
    if (inCode && codeLines.length) {
      html.push(`<pre><code>${escapeHTML(codeLines.join('\n'))}</code></pre>`);
    }
    return html.join('');
  }

  /**
   * Splits an elapsed millisecond duration into days, hours, minutes, and seconds
   * for adaptive progress and evaluation timing display.
   */
  function decomposeElapsedMs(ms) {
    const safeMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
    const totalWholeSeconds = Math.floor(safeMs / 1000);
    const days = Math.floor(totalWholeSeconds / 86400);
    const hours = Math.floor((totalWholeSeconds % 86400) / 3600);
    const minutes = Math.floor((totalWholeSeconds % 3600) / 60);
    const seconds = totalWholeSeconds % 60;
    return {
      ms: safeMs,
      totalSeconds: safeMs / 1000,
      totalWholeSeconds,
      days,
      hours,
      minutes,
      seconds
    };
  }

  const api = {
    DEFAULT_MAX_ROWS,
    DEFAULT_MAX_BYTES,
    buildAiPayload,
    extractGpsTracks,
    composeEvaluationInput,
    renderSafeMarkdown,
    summarizeSession,
    pickRepresentativeIndices,
    decomposeElapsedMs
  };

  if (isNode) module.exports = api;
  else root.AiPayload = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
