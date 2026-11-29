// Main-process geographic enrichment for GPS-enabled telemetry:
// 1) Open-Meteo Elevation API (90m Copernicus DEM, batched, no API key)
// 2) OpenStreetMap Nominatim reverse geocoding (1 req/sec throttled, cached)
// 3) OpenStreetMap Overpass API road/surface classification (compact bbox, cached)

const EARTH_RADIUS_M = 6371008.8;
const GEO_TIMEOUT_MS = 8000;
const NOMINATIM_MIN_GAP_MS = 1100;
const MAX_OVERPASS_BBOX_DEG = 0.45;
const MAX_SEGMENT_MATCH_M = 45;

const radians = deg => (deg * Math.PI) / 180;

function haversineMeters(a, b) {
  const dLat = radians(b.lat - a.lat);
  const dLng = radians((((b.lng - a.lng) + 540) % 360) - 180);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(radians(a.lat)) * Math.cos(radians(b.lat)) * Math.sin(dLng / 2) ** 2;
  return EARTH_RADIUS_M * 2 * Math.asin(Math.sqrt(Math.min(1, h)));
}

function pointToSegmentMeters(point, segA, segB) {
  const midLatRad = radians(point.lat);
  const scaleX = Math.cos(midLatRad) * 111320;
  const scaleY = 110540;
  const px = (point.lng - segA.lng) * scaleX;
  const py = (point.lat - segA.lat) * scaleY;
  const bx = (segB.lng - segA.lng) * scaleX;
  const by = (segB.lat - segA.lat) * scaleY;
  const lenSq = bx * bx + by * by;
  const t = lenSq > 0 ? Math.max(0, Math.min(1, (px * bx + py * by) / lenSq)) : 0;
  const dx = px - t * bx;
  const dy = py - t * by;
  return Math.hypot(dx, dy);
}

function classifyOsmSurface(tags = {}) {
  const surface = String(tags.surface || '').toLowerCase();
  const tracktype = String(tags.tracktype || '').toLowerCase();
  const highway = String(tags.highway || '').toLowerCase();

  if (/(asphalt|paved|concrete|paving_stones|sett|cobblestone|metal|chipseal)/.test(surface)) {
    return 'Asphalt / Paved';
  }
  if (/(fine_gravel|gravel|compacted|pebblestone|crushed_limestone)/.test(surface) || tracktype === 'grade1' || tracktype === 'grade2') {
    return 'Gravel / Compacted';
  }
  if (/(unpaved|dirt|earth|ground|mud|sand|grass|wood|rock|clay)/.test(surface) || /^grade[345]$/.test(tracktype)) {
    return 'Dirt / Trail / Unpaved';
  }
  if (/(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|cycleway)/.test(highway)) {
    return 'Asphalt / Paved';
  }
  if (/(track|path|bridleway|footway)/.test(highway)) {
    return highway === 'track' || highway === 'bridleway' ? 'Dirt / Trail / Unpaved' : 'Unknown';
  }
  return 'Unknown';
}

function summarizeElevationAndSlopes(enrichedTracks) {
  let minElev = Infinity;
  let maxElev = -Infinity;
  let totalAscent = 0;
  let totalDescent = 0;

  const bands = {
    'Steep uphill (>8%)': { distM: 0, gradeWeighted: 0, assistSum: 0, assistCounts: new Map(), cadenceSum: 0, cadenceN: 0, riderSum: 0, riderN: 0, motorSum: 0, motorN: 0, speedSum: 0, speedN: 0, samples: 0 },
    'Moderate climb (3% to 8%)': { distM: 0, gradeWeighted: 0, assistSum: 0, assistCounts: new Map(), cadenceSum: 0, cadenceN: 0, riderSum: 0, riderN: 0, motorSum: 0, motorN: 0, speedSum: 0, speedN: 0, samples: 0 },
    'Flat / Rolling (-3% to 3%)': { distM: 0, gradeWeighted: 0, assistSum: 0, assistCounts: new Map(), cadenceSum: 0, cadenceN: 0, riderSum: 0, riderN: 0, motorSum: 0, motorN: 0, speedSum: 0, speedN: 0, samples: 0 },
    'Descent (<-3%)': { distM: 0, gradeWeighted: 0, assistSum: 0, assistCounts: new Map(), cadenceSum: 0, cadenceN: 0, riderSum: 0, riderN: 0, motorSum: 0, motorN: 0, speedSum: 0, speedN: 0, samples: 0 }
  };

  let steepestClimb = null;

  for (const track of enrichedTracks) {
    const pts = track.points;
    if (!pts || pts.length < 2) continue;

    for (const p of pts) {
      if (Number.isFinite(p.elevM)) {
        if (p.elevM < minElev) minElev = p.elevM;
        if (p.elevM > maxElev) maxElev = p.elevM;
      }
    }

    // Smooth elevation across neighboring points to dampen 90m DEM quantization steps.
    const smoothed = pts.map((p, idx) => {
      if (!Number.isFinite(p.elevM)) return null;
      const vals = [pts[idx - 1]?.elevM, p.elevM, pts[idx + 1]?.elevM].filter(Number.isFinite);
      return vals.reduce((a, b) => a + b, 0) / vals.length;
    });

    let anchorIdx = 0;
    for (let i = 1; i < pts.length; i++) {
      const prevElev = smoothed[i - 1];
      const currElev = smoothed[i];
      if (Number.isFinite(prevElev) && Number.isFinite(currElev)) {
        const delta = currElev - prevElev;
        if (delta > 1.5) totalAscent += delta;
        else if (delta < -1.5) totalDescent += Math.abs(delta);
      }

      const spanDist = haversineMeters(pts[anchorIdx], pts[i]);
      if ((spanDist >= 35 || i === pts.length - 1) && spanDist > 5 && Number.isFinite(smoothed[anchorIdx]) && Number.isFinite(currElev)) {
        const gradePct = ((currElev - smoothed[anchorIdx]) / spanDist) * 100;
        const clampedGrade = Math.max(-35, Math.min(35, gradePct));
        const bandName = clampedGrade > 8
          ? 'Steep uphill (>8%)'
          : clampedGrade >= 3
            ? 'Moderate climb (3% to 8%)'
            : clampedGrade >= -3
              ? 'Flat / Rolling (-3% to 3%)'
              : 'Descent (<-3%)';

        const bucket = bands[bandName];
        bucket.distM += spanDist;
        bucket.gradeWeighted += clampedGrade * spanDist;

        for (let k = anchorIdx; k <= i; k++) {
          const sample = pts[k];
          bucket.samples++;
          if (Number.isFinite(sample.assist)) {
            const lvl = Math.round(sample.assist);
            bucket.assistSum += lvl;
            bucket.assistCounts.set(lvl, (bucket.assistCounts.get(lvl) || 0) + 1);
          }
          if (Number.isFinite(sample.cadence) && sample.cadence > 0) { bucket.cadenceSum += sample.cadence; bucket.cadenceN++; }
          if (Number.isFinite(sample.riderW) && sample.riderW > 0) { bucket.riderSum += sample.riderW; bucket.riderN++; }
          if (Number.isFinite(sample.motorW) && sample.motorW >= 0) { bucket.motorSum += sample.motorW; bucket.motorN++; }
          if (Number.isFinite(sample.speedKmh) && sample.speedKmh > 0) { bucket.speedSum += sample.speedKmh; bucket.speedN++; }
        }

        if (clampedGrade >= 4 && (!steepestClimb || clampedGrade > steepestClimb.gradePct)) {
          const slice = pts.slice(anchorIdx, i + 1);
          const avg = (arr, pred = () => true) => {
            const valid = arr.filter(v => Number.isFinite(v) && pred(v));
            return valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : null;
          };
          steepestClimb = {
            session: track.name,
            gradePct: clampedGrade,
            elevM: currElev,
            assist: avg(slice.map(s => s.assist)),
            cadence: avg(slice.map(s => s.cadence), v => v > 0),
            speedKmh: avg(slice.map(s => s.speedKmh), v => v > 0),
            motorW: avg(slice.map(s => s.motorW), v => v >= 0),
            riderW: avg(slice.map(s => s.riderW), v => v > 0)
          };
        }
        anchorIdx = i;
      }
    }
  }

  if (!Number.isFinite(minElev)) return null;
  const totalBandDist = Object.values(bands).reduce((sum, b) => sum + b.distM, 0);
  const bandRows = Object.entries(bands)
    .filter(([, b]) => b.distM > 0 && b.samples > 0)
    .map(([name, b]) => {
      const totalAssistSamples = [...b.assistCounts.values()].reduce((a, c) => a + c, 0);
      const assistMix = totalAssistSamples
        ? [...b.assistCounts.entries()]
            .sort((a, c) => a[0] - c[0])
            .map(([lvl, cnt]) => `L${lvl}:${Math.round((cnt / totalAssistSamples) * 100)}%`)
            .join(' ')
        : '';
      return {
        band: name,
        distanceKm: b.distM / 1000,
        sharePct: totalBandDist > 0 ? (b.distM / totalBandDist) * 100 : 0,
        avgGradePct: b.gradeWeighted / b.distM,
        avgAssist: totalAssistSamples ? b.assistSum / totalAssistSamples : null,
        assistMix,
        avgCadence: b.cadenceN ? b.cadenceSum / b.cadenceN : null,
        avgRiderW: b.riderN ? b.riderSum / b.riderN : null,
        avgMotorW: b.motorN ? b.motorSum / b.motorN : null,
        avgSpeedKmh: b.speedN ? b.speedSum / b.speedN : null
      };
    });

  return {
    minElevM: minElev,
    maxElevM: maxElev,
    rangeM: maxElev - minElev,
    totalAscentM: totalAscent,
    totalDescentM: totalDescent,
    bandRows,
    steepestClimb
  };
}

function classifyTrackSurfaces(tracks, ways) {
  const totals = {
    'Asphalt / Paved': 0,
    'Gravel / Compacted': 0,
    'Dirt / Trail / Unpaved': 0,
    'Unknown': 0
  };
  let totalDistM = 0;

  const parsedWays = (Array.isArray(ways) ? ways : [])
    .filter(w => w.type === 'way' && Array.isArray(w.geometry) && w.geometry.length >= 2)
    .map(w => {
      let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
      const geom = w.geometry.map(g => {
        if (g.lat < minLat) minLat = g.lat;
        if (g.lat > maxLat) maxLat = g.lat;
        if (g.lon < minLng) minLng = g.lon;
        if (g.lon > maxLng) maxLng = g.lon;
        return { lat: g.lat, lng: g.lon };
      });
      return { category: classifyOsmSurface(w.tags), geom, minLat, maxLat, minLng, maxLng };
    });

  for (const track of tracks) {
    const pts = track.points;
    if (!pts || pts.length < 2) continue;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      const distM = haversineMeters(a, b);
      if (!Number.isFinite(distM) || distM <= 0 || distM > 2000) continue;
      const mid = { lat: (a.lat + b.lat) / 2, lng: (a.lng + b.lng) / 2 };

      let bestDist = Infinity;
      let bestCategory = 'Unknown';
      for (const way of parsedWays) {
        if (mid.lat < way.minLat - 0.001 || mid.lat > way.maxLat + 0.001 ||
            mid.lng < way.minLng - 0.0015 || mid.lng > way.maxLng + 0.0015) continue;
        for (let k = 1; k < way.geom.length; k++) {
          const d = pointToSegmentMeters(mid, way.geom[k - 1], way.geom[k]);
          if (d < bestDist) {
            bestDist = d;
            bestCategory = way.category;
          }
        }
      }
      const category = bestDist <= MAX_SEGMENT_MATCH_M ? bestCategory : 'Unknown';
      totals[category] += distM;
      totalDistM += distM;
    }
  }

  if (totalDistM <= 0) return [];
  return Object.entries(totals)
    .filter(([, distM]) => distM > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([category, distM]) => ({
      category,
      distanceKm: distM / 1000,
      sharePct: (distM / totalDistM) * 100
    }));
}

function formatLocationLabel(address = {}) {
  const locality = address.city || address.town || address.village || address.municipality || address.hamlet || address.suburb || address.county || '';
  const region = address.state || address.region || '';
  const country = address.country || '';
  return [locality, region, country].filter(Boolean).join(', ');
}

function createGeoEnricher({ fetchImpl = fetch, version = '1.0.0' } = {}) {
  const elevationCache = new Map();
  const nominatimCache = new Map();
  const overpassCache = new Map();
  let lastNominatimAt = 0;
  const userAgent = `ApexTelemetry/${version} (desktop ride viewer; https://github.com/apexdrive/apex-telemetry)`;

  async function fetchWithTimeout(url, options = {}, parentSignal) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('GEO_TIMEOUT')), GEO_TIMEOUT_MS);
    const onParentAbort = () => controller.abort(parentSignal.reason);
    parentSignal?.addEventListener('abort', onParentAbort, { once: true });
    try {
      return await fetchImpl(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    }
  }

  async function populateElevations(tracks, signal) {
    // Select up to 100 representative GPS points across tracks per Open-Meteo batch request.
    const allRefs = [];
    const maxTotal = 180;
    const perTrackLimit = Math.max(6, Math.floor(maxTotal / Math.max(1, tracks.length)));
    for (const track of tracks) {
      const pts = track.points || [];
      if (!pts.length) continue;
      const step = Math.max(1, Math.ceil(pts.length / perTrackLimit));
      const sampled = [];
      for (let i = 0; i < pts.length; i += step) sampled.push(i);
      if (sampled[sampled.length - 1] !== pts.length - 1) sampled.push(pts.length - 1);
      for (const idx of sampled) {
        allRefs.push({ track, idx, lat: pts[idx].lat, lng: pts[idx].lng });
      }
    }

    const uncached = [];
    for (const ref of allRefs) {
      const key = `${ref.lat.toFixed(4)},${ref.lng.toFixed(4)}`;
      if (elevationCache.has(key)) {
        ref.track.points[ref.idx].elevM = elevationCache.get(key);
      } else {
        uncached.push({ ...ref, key });
      }
    }

    for (let offset = 0; offset < uncached.length; offset += 100) {
      if (signal?.aborted) break;
      const chunk = uncached.slice(offset, offset + 100);
      const lats = chunk.map(c => c.lat.toFixed(5)).join(',');
      const lngs = chunk.map(c => c.lng.toFixed(5)).join(',');
      try {
        const res = await fetchWithTimeout(
          `https://api.open-meteo.com/v1/elevation?latitude=${lats}&longitude=${lngs}`,
          { headers: { 'User-Agent': userAgent } },
          signal
        );
        if (!res.ok) continue;
        const data = await res.json();
        const elevations = Array.isArray(data?.elevation) ? data.elevation : [];
        chunk.forEach((item, idx) => {
          const val = Number(elevations[idx]);
          if (Number.isFinite(val)) {
            elevationCache.set(item.key, val);
            item.track.points[item.idx].elevM = val;
          }
        });
      } catch {
        // Degrade gracefully when offline or rate-limited.
      }
    }

    // Interpolate any intermediate points inside each track that didn't hit a batch slot.
    for (const track of tracks) {
      const pts = track.points || [];
      const known = [];
      for (let i = 0; i < pts.length; i++) {
        if (Number.isFinite(pts[i].elevM)) known.push(i);
      }
      if (!known.length) continue;
      for (let k = 0; k < known.length - 1; k++) {
        const a = known[k], b = known[k + 1];
        if (b - a <= 1) continue;
        const eA = pts[a].elevM, eB = pts[b].elevM;
        for (let m = a + 1; m < b; m++) {
          pts[m].elevM = eA + ((eB - eA) * (m - a)) / (b - a);
        }
      }
    }
  }

  async function resolveLocations(tracks, signal) {
    const clusters = new Map();
    for (const track of tracks) {
      const first = track.points?.[0];
      if (!first) continue;
      const clusterKey = `${(Math.round(first.lat * 20) / 20).toFixed(2)},${(Math.round(first.lng * 20) / 20).toFixed(2)}`;
      if (!clusters.has(clusterKey)) clusters.set(clusterKey, { lat: first.lat, lng: first.lng, count: 0 });
      clusters.get(clusterKey).count++;
    }
    const topClusters = [...clusters.values()].sort((a, b) => b.count - a.count).slice(0, 2);
    const results = [];

    for (const cluster of topClusters) {
      if (signal?.aborted) break;
      const cacheKey = `${cluster.lat.toFixed(3)},${cluster.lng.toFixed(3)}`;
      let label = nominatimCache.get(cacheKey);
      if (!label) {
        const elapsed = Date.now() - lastNominatimAt;
        if (lastNominatimAt > 0 && elapsed < NOMINATIM_MIN_GAP_MS) {
          await new Promise(resolve => setTimeout(resolve, NOMINATIM_MIN_GAP_MS - elapsed));
        }
        if (signal?.aborted) break;
        lastNominatimAt = Date.now();
        try {
          const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${cluster.lat.toFixed(5)}&lon=${cluster.lng.toFixed(5)}&zoom=13&addressdetails=1`;
          const res = await fetchWithTimeout(url, { headers: { 'User-Agent': userAgent, 'Accept-Language': 'en' } }, signal);
          if (res.ok) {
            const data = await res.json();
            label = formatLocationLabel(data?.address) || String(data?.display_name || '').split(',').slice(0, 3).join(',').trim();
            if (label) nominatimCache.set(cacheKey, label);
          }
        } catch {}
      }
      if (label) results.push({ area: label, sessions: cluster.count });
    }
    return results;
  }

  async function resolveSurfaces(tracks, signal) {
    const withBounds = [];
    for (const track of tracks) {
      const pts = track.points || [];
      if (pts.length < 2) continue;
      let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
      for (const p of pts) {
        if (p.lat < minLat) minLat = p.lat;
        if (p.lat > maxLat) maxLat = p.lat;
        if (p.lng < minLng) minLng = p.lng;
        if (p.lng > maxLng) maxLng = p.lng;
      }
      if ((maxLat - minLat) <= MAX_OVERPASS_BBOX_DEG && (maxLng - minLng) <= MAX_OVERPASS_BBOX_DEG) {
        withBounds.push({ track, minLat, maxLat, minLng, maxLng });
      }
    }
    if (!withBounds.length) return { rows: [], sampledSessions: 0 };

    // If all tracks fit within one compact bounding box, one Overpass query classifies every ride.
    const globalMinLat = Math.min(...withBounds.map(t => t.minLat));
    const globalMaxLat = Math.max(...withBounds.map(t => t.maxLat));
    const globalMinLng = Math.min(...withBounds.map(t => t.minLng));
    const globalMaxLng = Math.max(...withBounds.map(t => t.maxLng));

    const queries = (globalMaxLat - globalMinLat) <= MAX_OVERPASS_BBOX_DEG && (globalMaxLng - globalMinLng) <= MAX_OVERPASS_BBOX_DEG
      ? [{
          tracks: withBounds.map(t => t.track),
          bbox: `${(globalMinLat - 0.002).toFixed(4)},${(globalMinLng - 0.002).toFixed(4)},${(globalMaxLat + 0.002).toFixed(4)},${(globalMaxLng + 0.002).toFixed(4)}`
        }]
      : withBounds.slice(0, 4).map(t => ({
          tracks: [t.track],
          bbox: `${(t.minLat - 0.002).toFixed(4)},${(t.minLng - 0.002).toFixed(4)},${(t.maxLat + 0.002).toFixed(4)},${(t.maxLng + 0.002).toFixed(4)}`
        }));

    const eligibleTracks = [...new Set(queries.flatMap(q => q.tracks))];
    const allWays = [];
    let queriedCount = 0;
    const seenBbox = new Set();
    for (const item of queries) {
      if (signal?.aborted) break;
      if (seenBbox.has(item.bbox)) {
        queriedCount++;
        continue;
      }
      seenBbox.add(item.bbox);
      let ways = overpassCache.get(item.bbox);
      if (!ways) {
        try {
          const query = `[out:json][timeout:8];way["highway"](${item.bbox});out tags geom;`;
          const res = await fetchWithTimeout('https://overpass-api.de/api/interpreter', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', 'User-Agent': userAgent },
            body: `data=${encodeURIComponent(query)}`
          }, signal);
          if (res.ok) {
            const data = await res.json();
            ways = Array.isArray(data?.elements) ? data.elements : [];
            overpassCache.set(item.bbox, ways);
          }
        } catch {}
      }
      if (Array.isArray(ways)) {
        allWays.push(...ways);
        queriedCount++;
      }
    }

    if (!queriedCount || !allWays.length) return { rows: [], sampledSessions: 0 };
    return { rows: classifyTrackSurfaces(eligibleTracks, allWays), sampledSessions: eligibleTracks.length };
  }

  function formatEnrichmentCsv({ locations, elevSummary, surfaceResult, totalSessions }) {
    const blocks = [];
    if (locations.length) {
      const lines = ['Area,Sessions_In_Area'];
      for (const loc of locations) lines.push(`"${String(loc.area).replace(/"/g, '""')}",${loc.sessions}`);
      blocks.push(`# Ride Locations CSV (OpenStreetMap Nominatim)\n${lines.join('\n')}`);
    }
    if (surfaceResult.rows.length) {
      const lines = ['Surface_Category,Distance_km,Share_Pct,Sampled_Sessions'];
      for (const row of surfaceResult.rows) {
        lines.push(`"${row.category}",${row.distanceKm.toFixed(2)},${row.sharePct.toFixed(1)},${surfaceResult.sampledSessions}/${totalSessions}`);
      }
      blocks.push(`# Route Surface Breakdown CSV (OpenStreetMap)\n${lines.join('\n')}`);
    }
    if (elevSummary) {
      const elevHeader = 'Min_Elevation_m,Max_Elevation_m,Elevation_Range_m,Total_Ascent_m,Total_Descent_m';
      const elevRow = `${elevSummary.minElevM.toFixed(0)},${elevSummary.maxElevM.toFixed(0)},${elevSummary.rangeM.toFixed(0)},${elevSummary.totalAscentM.toFixed(0)},${elevSummary.totalDescentM.toFixed(0)}`;
      blocks.push(`# Elevation Profile CSV (Open-Meteo Copernicus DEM)\n${elevHeader}\n${elevRow}`);

      if (elevSummary.bandRows.length) {
        const bandLines = ['Slope_Band,Distance_km,Share_Pct,Avg_Grade_Pct,Avg_Assist_Level,Assist_Distribution,Avg_Cadence_RPM,Avg_Rider_W,Avg_Motor_W,Avg_Speed_kmh'];
        for (const b of elevSummary.bandRows) {
          bandLines.push([
            `"${b.band}"`,
            b.distanceKm.toFixed(2),
            b.sharePct.toFixed(1),
            b.avgGradePct.toFixed(1),
            b.avgAssist !== null ? b.avgAssist.toFixed(2) : '',
            `"${b.assistMix}"`,
            b.avgCadence !== null ? b.avgCadence.toFixed(0) : '',
            b.avgRiderW !== null ? b.avgRiderW.toFixed(0) : '',
            b.avgMotorW !== null ? b.avgMotorW.toFixed(0) : '',
            b.avgSpeedKmh !== null ? b.avgSpeedKmh.toFixed(1) : ''
          ].join(','));
        }
        blocks.push(`# Slope & Telemetry Cross-Analysis CSV\n${bandLines.join('\n')}`);
      }

      if (elevSummary.steepestClimb) {
        const c = elevSummary.steepestClimb;
        const header = 'Session_Name,Max_Sustained_Grade_Pct,Elevation_m,Avg_Assist_Level,Avg_Cadence_RPM,Avg_Speed_kmh,Avg_Motor_W,Avg_Rider_W';
        const row = [
          `"${String(c.session).replace(/"/g, '""')}"`,
          c.gradePct.toFixed(1),
          c.elevM.toFixed(0),
          c.assist !== null ? c.assist.toFixed(1) : '',
          c.cadence !== null ? c.cadence.toFixed(0) : '',
          c.speedKmh !== null ? c.speedKmh.toFixed(1) : '',
          c.motorW !== null ? c.motorW.toFixed(0) : '',
          c.riderW !== null ? c.riderW.toFixed(0) : ''
        ].join(',');
        blocks.push(`# Steepest Climb Highlight CSV\n${header}\n${row}`);
      }
    }
    return blocks.join('\n\n');
  }

  async function enrich({ tracks = [], signal } = {}) {
    const validTracks = (Array.isArray(tracks) ? tracks : [])
      .map(t => ({
        name: t.name || 'session.csv',
        points: (Array.isArray(t.points) ? t.points : [])
          .filter(p => Number.isFinite(p?.lat) && Number.isFinite(p?.lng))
          .map(p => ({ ...p }))
      }))
      .filter(t => t.points.length > 0);

    if (!validTracks.length) return { csvAppendix: '', enriched: false };

    const [locations, , surfaceResult] = await Promise.all([
      resolveLocations(validTracks, signal),
      populateElevations(validTracks, signal),
      resolveSurfaces(validTracks, signal)
    ]);

    const elevSummary = summarizeElevationAndSlopes(validTracks);
    const csvAppendix = formatEnrichmentCsv({
      locations,
      elevSummary,
      surfaceResult,
      totalSessions: validTracks.length
    });

    return {
      enriched: Boolean(csvAppendix),
      csvAppendix,
      locations,
      elevSummary,
      surfaces: surfaceResult.rows
    };
  }

  return { enrich, classifyOsmSurface, classifyTrackSurfaces, summarizeElevationAndSlopes };
}

module.exports = {
  createGeoEnricher,
  classifyOsmSurface,
  classifyTrackSurfaces,
  summarizeElevationAndSlopes,
  haversineMeters
};
