// ============================================================
// NEXUS — "WHAT YOU MISSED" INSIGHT ENGINE
//
// Searches a dataset for findings a person would not think to
// look for, then ranks them. Every statistical test that runs —
// including the ones that find nothing — goes into one pool, and
// the pool is corrected for multiple comparisons
// (Benjamini–Hochberg) before anything is shown. That keeps
// "we tested 2,000 combinations and one looked odd by chance"
// out of the results.
//
// Detectors
//   segment        a group performs very differently from the rest
//   divergence     a group is trending the opposite way to the rest
//   concentration  a few values account for most of a metric
//   shift          a metric stepped up/down at a point in time and stayed
//   spike          a single period is far outside the normal range
//   simpson        a relationship reverses inside every group
//   quality        data traps: label variants, placeholders,
//                  impossible values, near-duplicates, and missing
//                  values clustered in one segment
// ============================================================

const FDR_LEVEL = 0.05;
const MAX_TEST_ROWS = 100000;
const MAX_METRICS = 10;
const MAX_DIMENSIONS = 12;
const MAX_SEGMENT_LEVELS = 30;
const MIN_GROUP = 5;

const MONEY_RE =
  /(revenue|sales|price|cost|amount|profit|income|salary|spend|budget|fee|payment|value|margin|earning|gmv|arr|mrr|ltv|cac|\$|usd|eur|gbp|inr)/i;
const BAD_WHEN_HIGH_RE =
  /(cost|churn|return|refund|defect|complaint|error|delay|late|cancel|loss|expense|bounce|fail|risk|debt|downtime|attrition|incident|fraud|abandon|unsubscribe|ticket|wait|lead.?time|turnover|absence|absent|injur|claim)/i;
const MEAN_AGG_RE =
  /(price|rate|score|age|rating|percent|pct|ratio|margin|avg|average|mean|tenure|temperature|temp|duration|salary|discount|probability|satisfaction|nps|weight|height|speed|time)/i;
const ID_NAME_RE =
  /(^id$|[_\s-]id$|^id[_\s-]|uuid|guid|zip|postal|phone|mobile|^index$|^row|serial|sku|isbn|code$)/i;

const POSITIVE_FLAGS = new Set(["1", "true", "yes", "y", "t"]);
const NEGATIVE_FLAGS = new Set(["0", "false", "no", "n", "f"]);

// ============================================================
// PUBLIC API
// ============================================================

export function findMissedInsights(dataset, analysis) {
  const empty = { findings: [], checks: 0, rowsAnalysed: 0, sampled: false };
  if (!dataset || !Array.isArray(dataset.rows) || !analysis) return empty;

  const allRows = dataset.rows;
  if (allRows.length < 12) return { ...empty, rowsAnalysed: allRows.length };

  const sampled = allRows.length > MAX_TEST_ROWS;
  const sampleIndex = sampled ? strideIndices(allRows.length, MAX_TEST_ROWS) : null;
  const testRows = sampled ? sampleIndex.map((i) => allRows[i]) : allRows;

  const ctx = buildContext(dataset, analysis, testRows);
  ctx.sampleIndex = sampleIndex;
  const pool = new TestPool();
  const descriptive = []; // findings that don't come from a significance test
  let descriptiveChecks = 0;

  detectSegments(ctx, pool);
  if (ctx.time) {
    detectDivergence(ctx, pool);
    detectShifts(ctx, pool);
  }
  detectSimpson(ctx, pool);
  detectMissingClusters(ctx, pool);

  const concentration = detectConcentration(ctx, allRows);
  descriptiveChecks += concentration.checks;
  descriptive.push(...concentration.findings);

  const quality = detectQuality(ctx, allRows);
  descriptiveChecks += quality.checks;
  descriptive.push(...quality.findings);

  const tested = pool.resolve(FDR_LEVEL);
  const findings = rank([...dedupe(tested), ...descriptive]);

  return {
    findings,
    checks: pool.size + descriptiveChecks,
    rowsAnalysed: testRows.length,
    totalRows: allRows.length,
    sampled,
  };
}

// Display formatting shared with the UI.
export function formatMetricValue(value, format) {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  if (format === "rate") return `${(value * 100).toFixed(Math.abs(value) < 0.1 ? 1 : 0)}%`;
  if (format === "r") return value.toFixed(2);
  if (format === "share") return `${(value * 100).toFixed(value < 0.1 ? 1 : 0)}%`;
  const prefix = format === "money" ? "$" : "";
  const abs = Math.abs(value);
  const sign = value < 0 ? "−" : "";
  if (abs >= 1e9) return `${sign}${prefix}${trim(abs / 1e9)}B`;
  if (abs >= 1e6) return `${sign}${prefix}${trim(abs / 1e6)}M`;
  if (abs >= 1e4) return `${sign}${prefix}${trim(abs / 1e3)}K`;
  if (abs >= 100) return `${sign}${prefix}${Math.round(abs).toLocaleString()}`;
  if (abs >= 1) return `${sign}${prefix}${trim(abs)}`;
  return `${sign}${prefix}${abs.toPrecision(2)}`;
}

function trim(n) {
  return n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1).replace(/\.0$/, "") : n.toFixed(2).replace(/0$/, "").replace(/\.0$/, "");
}

function pct(change) {
  const v = Math.round(change * 100);
  return `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v)}%`;
}

// ============================================================
// CONTEXT: column roles, parsed values, time buckets
// ============================================================

function buildContext(dataset, analysis, rows) {
  const columns = dataset.columns || Object.keys(rows[0] || {});
  const types = analysis.columnTypes || {};
  const unique = analysis.uniqueCounts || {};

  // ---------- time ----------
  const realDates = [];
  const textColumns = [...(analysis.categoricalColumns || [])];
  for (const col of analysis.dateColumns || []) {
    const values = rows.filter((r) => !isMissing(r[col]));
    const parsed = values.filter((r) => parseDate(r[col]) !== null).length;
    if (values.length && parsed / values.length >= 0.8) realDates.push(col);
    else textColumns.push(col); // e.g. "CUST-100", which Date.parse accepts
  }
  const time = buildTime(rows, realDates);

  // ---------- metrics ----------
  const metrics = [];
  for (const col of analysis.numericColumns || []) {
    if (time && col === time.column) continue;
    if (ID_NAME_RE.test(col)) continue;
    const values = rows.map((r) => toNumber(r[col]));
    const finite = values.filter(Number.isFinite);
    if (finite.length < 12) continue;
    if (new Set(finite).size < 3) continue;
    if (looksLikeRowIndex(finite)) continue;
    const money = MONEY_RE.test(col);
    const nonNegative = finite.every((v) => v >= 0);
    const agg = MEAN_AGG_RE.test(col) || !nonNegative ? "mean" : "sum";
    metrics.push({
      column: col,
      label: prettify(col),
      values,
      format: money ? "money" : "number",
      agg,
      additive: agg === "sum",
      badWhenHigh: BAD_WHEN_HIGH_RE.test(col),
      priority: (money ? 2 : 0) + (BAD_WHEN_HIGH_RE.test(col) ? 1 : 0),
    });
  }

  // Yes/no style columns become rate metrics (e.g. churn rate).
  for (const col of analysis.binaryColumns || []) {
    const raw = rows.map((r) => r[col]);
    const distinct = [...new Set(raw.filter((v) => !isMissing(v)).map(flagKey))];
    if (distinct.length !== 2) continue;
    if (!distinct.every((v) => POSITIVE_FLAGS.has(v) || NEGATIVE_FLAGS.has(v))) continue;
    metrics.push({
      column: col,
      label: `${prettify(col)} rate`,
      values: raw.map((v) => (isMissing(v) ? NaN : POSITIVE_FLAGS.has(flagKey(v)) ? 1 : 0)),
      format: "rate",
      agg: "mean",
      additive: false,
      badWhenHigh: BAD_WHEN_HIGH_RE.test(col),
      priority: 2,
    });
  }

  metrics.sort((a, b) => b.priority - a.priority);
  metrics.length = Math.min(metrics.length, MAX_METRICS);

  // ---------- dimensions (for segment tests) ----------
  const dims = [];
  const candidateDims = [...textColumns, ...(analysis.binaryColumns || [])];
  for (const col of candidateDims) {
    if (["empty", "constant", "identifier"].includes(types[col])) continue;
    if (time && col === time.column) continue;
    const levels = unique[col] ?? 0;
    if (levels < 2 || levels > MAX_SEGMENT_LEVELS) continue;
    dims.push(makeDimension(col, rows));
  }
  // Small-integer numeric columns (store number, rating 1–5…) also segment well.
  for (const col of analysis.numericColumns || []) {
    if (time && col === time.column) continue;
    if (dims.some((d) => d.column === col)) continue;
    const finite = rows.map((r) => toNumber(r[col])).filter(Number.isFinite);
    const distinct = new Set(finite);
    if (distinct.size >= 2 && distinct.size <= 8 && finite.every(Number.isInteger) && !ID_NAME_RE.test(col)) {
      dims.push(makeDimension(col, rows));
    }
  }
  dims.sort((a, b) => a.levels.length - b.levels.length);
  dims.length = Math.min(dims.length, MAX_DIMENSIONS);

  return { rows, columns, analysis, time, metrics, dims, types, unique, textColumns, realDates };
}

function makeDimension(column, rows) {
  const keys = rows.map((r) => (isMissing(r[column]) ? null : displayKey(r[column])));
  const counts = new Map();
  keys.forEach((k) => k !== null && counts.set(k, (counts.get(k) || 0) + 1));
  const levels = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([key, count]) => ({ key, count }));
  return { column, label: prettify(column), keys, levels };
}

function buildTime(rows, dateColumns) {
  let best = null;
  for (const col of dateColumns) {
    const stamps = rows.map((r) => parseDate(r[col]));
    const valid = stamps.filter((t) => t !== null);
    if (valid.length < rows.length * 0.8 || valid.length < 12) continue;
    if (new Set(valid).size < 6) continue;
    if (!best || valid.length > best.valid) best = { column: col, stamps, valid: valid.length };
  }
  if (!best) return null;

  const valid = best.stamps.filter((t) => t !== null);
  const min = Math.min(...valid);
  const max = Math.max(...valid);
  const spanDays = (max - min) / 86400000;
  const unit = spanDays <= 90 ? "day" : spanDays <= 730 ? "week" : spanDays <= 3650 ? "month" : "year";

  const bucketOf = best.stamps.map((t) => (t === null ? null : bucketStart(t, unit)));
  const starts = [...new Set(bucketOf.filter((b) => b !== null))].sort((a, b) => a - b);
  const index = new Map(starts.map((s, i) => [s, i]));
  const rowBucket = bucketOf.map((b) => (b === null ? -1 : index.get(b)));

  const counts = new Array(starts.length).fill(0);
  rowBucket.forEach((b) => b >= 0 && counts[b]++);

  // A partial first/last period (e.g. a month that's only half over)
  // looks like a sudden drop. Drop edge buckets with far fewer rows
  // than a typical one.
  const typical = median(counts);
  let from = 0;
  let to = starts.length - 1;
  if (counts[to] < typical * 0.5) to--;
  if (counts[from] < typical * 0.5) from++;

  if (to - from + 1 < 6) return null;

  return {
    column: best.column,
    label: prettify(best.column),
    unit,
    starts: starts.slice(from, to + 1),
    labels: starts.slice(from, to + 1).map((s) => bucketLabel(s, unit)),
    rowBucket: rowBucket.map((b) => (b < from || b > to ? -1 : b - from)),
    trimmed: from > 0 || to < starts.length - 1,
  };
}

function bucketStats(ctx, metric) {
  const out = ctx.time.starts.map(() => ({ n: 0, sum: 0, sumSq: 0 }));
  ctx.time.rowBucket.forEach((b, i) => {
    const v = metric.values[i];
    if (b < 0 || !Number.isFinite(v)) return;
    out[b].n++;
    out[b].sum += v;
    out[b].sumSq += v * v;
  });
  return out.map(finishStats);
}

function mergeStats(list) {
  return finishStats(list.reduce((a, s) => ({ n: a.n + s.n, sum: a.sum + s.sum, sumSq: a.sumSq + s.sumSq }), { n: 0, sum: 0, sumSq: 0 }));
}

function finishStats({ n, sum, sumSq }) {
  const mean = n ? sum / n : NaN;
  return { n, sum, sumSq, mean, variance: n > 1 ? Math.max(0, (sumSq - n * mean * mean) / (n - 1)) : 0 };
}

// Aggregate a metric per time bucket, optionally only for some rows.
function series(ctx, metric, include) {
  const n = ctx.time.starts.length;
  const sums = new Array(n).fill(0);
  const counts = new Array(n).fill(0);
  ctx.time.rowBucket.forEach((b, i) => {
    if (b < 0 || (include && !include(i))) return;
    const v = metric ? metric.values[i] : 1;
    if (!Number.isFinite(v)) return;
    sums[b] += v;
    counts[b]++;
  });
  if (!metric || metric.agg === "sum") return sums;
  return sums.map((s, i) => (counts[i] ? s / counts[i] : NaN));
}

// ============================================================
// DETECTOR: hidden segments
// ============================================================

function detectSegments(ctx, pool) {
  for (const dim of ctx.dims) {
    for (const metric of ctx.metrics) {
      if (metric.column === dim.column) continue;
      const groups = groupValues(dim, metric);
      const usable = groups.filter((g) => g.stats.n >= MIN_GROUP);
      if (usable.length < 2) continue;
      const total = summarize(groups.flatMap((g) => g.values));

      for (const g of usable) {
        const rest = subtract(total, g.stats);
        if (rest.n < MIN_GROUP) continue;
        const test = welch(g.stats, rest);
        if (!test) continue;

        const d = cohensD(g.stats, rest);
        const lift = rest.mean !== 0 ? g.stats.mean / rest.mean - 1 : NaN;
        const share = g.stats.n / total.n;
        const meaningful =
          Math.abs(d) >= 0.35 &&
          (metric.format === "rate"
            ? Math.abs(g.stats.mean - rest.mean) >= 0.04
            : !Number.isFinite(lift) || Math.abs(lift) >= 0.12);

        pool.add(test.p, meaningful ? () => segmentFinding(ctx, dim, metric, g, rest, groups, test, d, lift, share) : null);
      }
    }
  }
}

function segmentFinding(ctx, dim, metric, g, rest, groups, test, d, lift, share) {
  const higher = g.stats.mean > rest.mean;
  const good = higher !== metric.badWhenHigh;
  const diff =
    metric.format === "rate"
      ? `${formatMetricValue(g.stats.mean, "rate")} vs ${formatMetricValue(rest.mean, "rate")}`
      : Number.isFinite(lift)
        ? `${pct(lift)} vs the rest`
        : `${formatMetricValue(g.stats.mean, metric.format)} vs ${formatMetricValue(rest.mean, metric.format)}`;

  const ratio = rest.mean !== 0 ? g.stats.mean / rest.mean : NaN;
  const headline =
    metric.format === "rate" && Number.isFinite(ratio) && ratio >= 1.5
      ? `${dim.label} “${g.key}” has ${trim(ratio)}× the ${metric.label.toLowerCase()} of everyone else`
      : `${dim.label} “${g.key}” averages ${higher ? "higher" : "lower"} ${metric.label.toLowerCase()} (${diff})`;

  const shown = groups.filter((x) => x.stats.n >= MIN_GROUP).slice(0, 8);
  if (!shown.includes(g)) shown.push(g);

  return {
    kind: "segment",
    tone: good ? "opportunity" : "risk",
    group: `${dim.column}=${g.key}|${higher ? "+" : "-"}`,
    pair: `${dim.column}|${metric.column}`,
    headline,
    detail: `${g.stats.n.toLocaleString()} rows (${Math.round(share * 100)}% of the data) average ${formatMetricValue(g.stats.mean, metric.format)} ${metric.label.toLowerCase()}, against ${formatMetricValue(rest.mean, metric.format)} for all other ${dim.label.toLowerCase()} values. ${good ? "Worth understanding what this group does differently — and whether it can be repeated." : "Worth investigating before it grows."}`,
    impact: clamp01(Math.min(Math.abs(d) / 1.2, 1) * (0.45 + 0.55 * Math.sqrt(Math.min(share * 2, 1)))),
    p: test.p,
    chart: {
      type: "bars",
      format: metric.format,
      caption: `Average ${metric.label.toLowerCase()} by ${dim.label.toLowerCase()}`,
      items: shown
        .map((x) => ({ label: x.key, value: x.stats.mean, highlight: x === g, note: `${x.stats.n} rows` }))
        .sort((a, b) => b.value - a.value),
    },
    proof: {
      method: `Welch's t-test comparing ${metric.label.toLowerCase()} in “${g.key}” against all other ${dim.label.toLowerCase()} values, corrected for every other test NEXUS ran.`,
      stats: [
        { label: `“${g.key}” average`, value: formatMetricValue(g.stats.mean, metric.format) },
        { label: "Everyone else", value: formatMetricValue(rest.mean, metric.format) },
        { label: "Rows in group", value: g.stats.n.toLocaleString() },
        { label: "Effect size (d)", value: d.toFixed(2) },
        { label: "p-value", value: formatP(test.p) },
      ],
      table: evidenceRows(ctx, g.indices, [dim.column, metric.column], metric, higher),
    },
  };
}

// ============================================================
// DETECTOR: a segment trending the opposite way to the rest
// ============================================================

function detectDivergence(ctx, pool) {
  const n = ctx.time.starts.length;
  if (n < 6) return;

  for (const dim of ctx.dims) {
    if (dim.levels.length > 12) continue;
    const levelIndex = new Map(dim.levels.map((l, i) => [l.key, i]));
    for (const metric of ctx.metrics) {
      if (metric.column === dim.column) continue;
      const grid = levelBucketGrid(ctx, dim, levelIndex, metric);

      dim.levels.forEach((level, li) => {
        if (level.count < 12) return;
        const seg = grid.value(li);
        const rest = grid.valueExcept(li);
        const segFit = slope(seg);
        const restFit = slope(rest);
        if (!segFit || !restFit) return;
        // The test: does log(segment / rest) trend over time? Shocks that hit
        // everyone (a spike month, seasonality) cancel out of the ratio.
        const ratioFit = slope(seg.map((v, b) => (v > 0 && rest[b] > 0 ? Math.log(v / rest[b]) : NaN)));
        if (!ratioFit) return;

        const segChange = halfChange(seg);
        const restChange = halfChange(rest);
        const opposite =
          Math.sign(segFit.slope) !== Math.sign(restFit.slope) &&
          Number.isFinite(segChange) &&
          Number.isFinite(restChange) &&
          Math.sign(segChange) !== Math.sign(restChange);
        const meaningful =
          opposite &&
          Math.sign(ratioFit.slope) === Math.sign(segChange) &&
          Math.abs(segChange) >= 0.15 &&
          Math.abs(restChange) >= 0.05;

        pool.add(ratioFit.p, meaningful ? () => divergenceFinding(ctx, dim, metric, level, seg, rest, ratioFit, segChange, restChange) : null);
      });
    }
  }
}

// Per-level, per-period sums and counts in a single pass over the rows.
function levelBucketGrid(ctx, dim, levelIndex, metric) {
  const L = dim.levels.length;
  const B = ctx.time.starts.length;
  const sums = new Float64Array(L * B);
  const counts = new Float64Array(L * B);
  ctx.time.rowBucket.forEach((b, i) => {
    if (b < 0) return;
    const k = dim.keys[i];
    if (k === null) return;
    const v = metric.values[i];
    if (!Number.isFinite(v)) return;
    const cell = levelIndex.get(k) * B + b;
    sums[cell] += v;
    counts[cell]++;
  });
  const finish = (s, c) => (metric.agg === "sum" ? s : c ? s / c : NaN);
  return {
    value(li) {
      return Array.from({ length: B }, (_, b) => finish(sums[li * B + b], counts[li * B + b]));
    },
    valueExcept(li) {
      return Array.from({ length: B }, (_, b) => {
        let s = 0;
        let c = 0;
        for (let l = 0; l < L; l++) {
          if (l === li) continue;
          s += sums[l * B + b];
          c += counts[l * B + b];
        }
        return finish(s, c);
      });
    },
  };
}

function divergenceFinding(ctx, dim, metric, level, seg, rest, fit, segChange, restChange) {
  const falling = segChange < 0;
  const good = falling === metric.badWhenHigh;
  const m = metric.label.toLowerCase();
  return {
    kind: "divergence",
    tone: good ? "opportunity" : "risk",
    group: `${dim.column}=${level.key}|trend`,
    headline: `${m.charAt(0).toUpperCase() + m.slice(1)} ${falling ? "fell" : "rose"} ${Math.abs(Math.round(segChange * 100))}% in “${level.key}” while the rest ${restChange > 0 ? "grew" : "declined"} ${Math.abs(Math.round(restChange * 100))}%`,
    detail: `Comparing the second half of the timeline with the first, “${level.key}” moved against every other ${dim.label.toLowerCase()} combined. Overall totals can hide this, because the rest of the data pulls in the other direction.`,
    impact: clamp01(Math.min(Math.abs(segChange - restChange) / 0.8, 1) * (0.5 + 0.5 * Math.sqrt(Math.min((level.count / ctx.rows.length) * 2, 1)))),
    p: fit.p,
    chart: {
      type: "line",
      caption: `${metric.label} over time — indexed (first half = 100), 3-${ctx.time.unit} rolling average`,
      labels: ctx.time.labels,
      series: [
        { name: level.key, values: smooth(indexSeries(seg)), highlight: true },
        { name: `All other ${pluralize(dim.label.toLowerCase())}`, values: smooth(indexSeries(rest)), highlight: false },
      ],
    },
    proof: {
      method: `Tracked “${level.key}” relative to all other ${dim.label.toLowerCase()} values combined, ${ctx.time.unit} by ${ctx.time.unit}, and tested whether that ratio trends over time. Using the ratio cancels out anything that hit everyone at once (seasonality, a one-off spike). Corrected for every other test NEXUS ran.`,
      stats: [
        { label: `“${level.key}” change`, value: pct(segChange) },
        { label: "Everyone else", value: pct(restChange) },
        { label: "Periods", value: `${ctx.time.labels.length} ${ctx.time.unit}s` },
        { label: "p-value", value: formatP(fit.p) },
      ],
      table: {
        columns: [prettify(ctx.time.column), level.key, `Other ${pluralize(dim.label.toLowerCase())}`],
        rows: ctx.time.labels.map((l, i) => [l, formatMetricValue(seg[i], metric.format), formatMetricValue(rest[i], metric.format)]),
        caption: `${metric.agg === "sum" ? "Total" : "Average"} ${m} per ${ctx.time.unit}`,
      },
    },
  };
}

// ============================================================
// DETECTOR: lasting shifts and one-off spikes over time
// ============================================================

function detectShifts(ctx, pool) {
  const candidates = [
    { column: "__rows", label: "Record volume", format: "number", agg: "sum", badWhenHigh: false, isCount: true },
    ...ctx.metrics,
  ];

  for (const metric of candidates) {
    const values = series(ctx, metric.isCount ? null : metric);
    const valid = values.filter(Number.isFinite);
    if (valid.length < 8) continue;

    // ---- step change: best single split, must beat a straight line ----
    let best = null;
    for (let s = 3; s <= values.length - 3; s++) {
      const left = values.slice(0, s).filter(Number.isFinite);
      const right = values.slice(s).filter(Number.isFinite);
      if (left.length < 3 || right.length < 3) continue;
      const sse = sumSq(left) + sumSq(right);
      if (!best || sse < best.sse) best = { s, sse, left, right };
    }
    if (best) {
      const a = summarize(best.left);
      const b = summarize(best.right);
      const test = welch(b, a);
      if (test) {
        const change = a.mean !== 0 ? b.mean / a.mean - 1 : NaN;
        const lineFit = linearSSE(values);
        // "Stayed there": the last few periods still sit on the new side.
        const tail = summarize(best.right.slice(-3));
        const persisted = Math.sign(tail.mean - a.mean) === Math.sign(b.mean - a.mean);
        const meaningful =
          Number.isFinite(change) && Math.abs(change) >= 0.15 && best.sse < lineFit * 0.8 && persisted;
        pool.add(test.p, meaningful ? () => shiftFinding(ctx, metric, values, best.s, a, b, change, test) : null);
      }
    }

    // ---- spikes in averages: the period's rows vs its neighbours' rows ----
    // A per-period average hides how many rows sit behind it, so test the
    // rows themselves (Welch), Bonferroni-corrected across periods.
    if (valid.length >= 10 && metric.agg === "mean" && !metric.isCount) {
      const stats = bucketStats(ctx, metric);
      stats.forEach((here, i) => {
        if (here.n < 5) return;
        const around = mergeStats(neighbours(stats, i, 3));
        const test = welch(here, around);
        if (!test) return;
        const p = Math.min(1, test.p * stats.length);
        const d = cohensD(here, around);
        const meaningful = Math.abs(d) >= 0.8 && Math.abs(test.t) >= 4;
        const z = test.t;
        pool.add(p, meaningful ? () => spikeFinding(ctx, metric, values, i, z, p, "rows") : null);
      });
    }

    // ---- spikes in totals: robust z-score against a rolling median ----
    if (valid.length >= 10 && metric.agg === "sum") {
      const resid = values.map((v, i) => (Number.isFinite(v) ? v - median(neighbours(values, i, 3)) : NaN));
      const finiteResid = resid.filter(Number.isFinite);
      const mad = median(finiteResid.map((r) => Math.abs(r - median(finiteResid))));
      if (mad > 0) {
        resid.forEach((r, i) => {
          if (!Number.isFinite(r)) return;
          const z = (0.6745 * r) / mad;
          // Two-sided normal tail, Bonferroni across the periods in this series.
          const p = Math.min(1, 2 * (1 - normalCdf(Math.abs(z))) * values.length);
          const meaningful = Math.abs(z) >= 4;
          pool.add(p, meaningful ? () => spikeFinding(ctx, metric, values, i, z, p) : null);
        });
      }
    }
  }
}

function shiftFinding(ctx, metric, values, split, before, after, change, test) {
  const down = change < 0;
  const good = down === metric.badWhenHigh;
  const when = ctx.time.labels[split];
  const m = metric.label.toLowerCase();
  return {
    kind: "shift",
    tone: metric.isCount ? "info" : good ? "opportunity" : "risk",
    group: `${metric.column}|shift`,
    headline: `${metric.label} ${down ? "dropped" : "jumped"} ${Math.abs(Math.round(change * 100))}% from ${when} — and stayed ${down ? "down" : "up"}`,
    detail: `Before ${when}, ${m} averaged ${formatMetricValue(before.mean, metric.format)} per ${ctx.time.unit}; since then it has averaged ${formatMetricValue(after.mean, metric.format)}. A lasting step like this usually has a specific cause — a price change, a lost customer, a new channel, a tracking change.`,
    impact: clamp01(Math.min(Math.abs(change) / 0.6, 1) * 0.9),
    p: test.p,
    chart: {
      type: "line",
      caption: `${metric.agg === "sum" ? "Total" : "Average"} ${m} per ${ctx.time.unit}`,
      labels: ctx.time.labels,
      format: metric.format,
      markAt: split,
      series: [{ name: metric.label, values, highlight: true }],
    },
    proof: {
      method: `Searched every possible split point in the ${ctx.time.unit}ly series and kept the one that best separates two levels (it had to fit clearly better than a steady trend). Welch's t-test compares periods before and after, corrected for every other test NEXUS ran.${ctx.time.trimmed ? " A partial first/last period was excluded so it can't fake a drop." : ""}`,
      stats: [
        { label: `Before ${when}`, value: formatMetricValue(before.mean, metric.format) },
        { label: "Since", value: formatMetricValue(after.mean, metric.format) },
        { label: "Change", value: pct(change) },
        { label: "p-value", value: formatP(test.p) },
      ],
      table: {
        columns: [prettify(ctx.time.column), metric.label],
        rows: ctx.time.labels.map((l, i) => [l, formatMetricValue(values[i], metric.format)]),
        highlightFrom: split,
      },
    },
  };
}

function spikeFinding(ctx, metric, values, i, z, p, mode = "robust") {
  const up = z > 0;
  const expected = median(neighbours(values, i, 3));
  const when = ctx.time.labels[i];
  return {
    kind: "spike",
    tone: "info",
    group: `spike|${i}`,
    headline: `Unusual ${up ? "spike" : "dip"} in ${metric.label.toLowerCase()} in ${when}`,
    detail: `${metric.label} was ${formatMetricValue(values[i], metric.format)} in ${when}, against roughly ${formatMetricValue(expected, metric.format)} expected from the surrounding periods. Check whether this was a real event, a one-off order, or a data-entry error.`,
    impact: clamp01(Math.min(Math.abs(z) / 10, 1) * 0.7),
    p,
    chart: {
      type: "line",
      caption: `${metric.agg === "sum" ? "Total" : "Average"} ${metric.label.toLowerCase()} per ${ctx.time.unit}`,
      labels: ctx.time.labels,
      format: metric.format,
      markPoint: i,
      series: [{ name: metric.label, values, highlight: true }],
    },
    proof: {
      method:
        mode === "rows"
          ? `Compared the rows in ${when} with the rows in the surrounding ${ctx.time.unit}s (Welch's t-test), corrected for every period tested and every other test NEXUS ran.`
          : `Compared each ${ctx.time.unit} with the median of its neighbours and scored the gap with a robust z-score (median absolute deviation), so one extreme value can't hide itself. Corrected for every period tested and every other test NEXUS ran.`,
      stats: [
        { label: when, value: formatMetricValue(values[i], metric.format) },
        { label: "Expected", value: formatMetricValue(expected, metric.format) },
        { label: mode === "rows" ? "t-statistic" : "Robust z", value: z.toFixed(1) },
        { label: "p-value", value: formatP(p) },
      ],
      table: metric.isCount
        ? null
        : evidenceRows(ctx, rowsInBucket(ctx, i), [ctx.time.column, metric.column], metric, up),
    },
  };
}

// ============================================================
// DETECTOR: Simpson's paradox (relationship flips inside groups)
// ============================================================

function detectSimpson(ctx, pool) {
  const metrics = ctx.metrics.filter((m) => m.format !== "rate").slice(0, 8);
  for (let a = 0; a < metrics.length; a++) {
    for (let b = a + 1; b < metrics.length; b++) {
      const x = metrics[a];
      const y = metrics[b];
      const pairs = [];
      for (let i = 0; i < ctx.rows.length; i++) {
        if (Number.isFinite(x.values[i]) && Number.isFinite(y.values[i])) pairs.push(i);
      }
      if (pairs.length < 30) continue;
      const overall = pearson(pairs.map((i) => x.values[i]), pairs.map((i) => y.values[i]));
      if (!overall || Math.abs(overall.r) < 0.2 || Math.abs(overall.r) > 0.98) continue;

      for (const dim of ctx.dims) {
        if (dim.column === x.column || dim.column === y.column) continue;
        const within = withinGroupCorrelation(pairs, dim, x, y);
        if (!within) continue;
        const flipped =
          Math.sign(within.r) !== Math.sign(overall.r) &&
          Math.abs(within.r) >= 0.2 &&
          within.agreeShare >= 0.6;
        pool.add(within.p, flipped ? () => simpsonFinding(dim, x, y, overall, within) : null);
      }
    }
  }
}

function withinGroupCorrelation(indices, dim, x, y) {
  const groups = new Map();
  for (const i of indices) {
    const k = dim.keys[i];
    if (k === null) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(i);
  }
  const usable = [...groups.entries()].filter(([, idx]) => idx.length >= 8);
  if (usable.length < 2) return null;

  // Centre each group on its own means, then correlate: the pooled
  // within-group correlation.
  const cx = [];
  const cy = [];
  const perGroup = [];
  for (const [key, idx] of usable) {
    const gx = idx.map((i) => x.values[i]);
    const gy = idx.map((i) => y.values[i]);
    const mx = avg(gx);
    const my = avg(gy);
    gx.forEach((v, j) => {
      cx.push(v - mx);
      cy.push(gy[j] - my);
    });
    const r = pearson(gx, gy);
    perGroup.push({ key, n: idx.length, r: r ? r.r : 0 });
  }
  const pooled = pearson(cx, cy);
  if (!pooled) return null;
  const df = cx.length - usable.length - 1;
  if (df < 5) return null;
  const t = pooled.r * Math.sqrt(df / Math.max(1e-12, 1 - pooled.r * pooled.r));
  const p = tTwoSided(t, df);
  const total = perGroup.reduce((s, g) => s + g.n, 0);
  const agree = perGroup.filter((g) => Math.sign(g.r) === Math.sign(pooled.r)).reduce((s, g) => s + g.n, 0);
  return { r: pooled.r, p, perGroup, agreeShare: agree / total };
}

function simpsonFinding(dim, x, y, overall, within) {
  const dirAll = overall.r > 0 ? "rises" : "falls";
  const dirIn = within.r > 0 ? "rises" : "falls";
  return {
    kind: "simpson",
    tone: "risk",
    group: `${x.column}~${y.column}|simpson`,
    headline: `The overall link between ${x.label.toLowerCase()} and ${y.label.toLowerCase()} is misleading — it reverses inside each ${dim.label.toLowerCase()}`,
    detail: `Across all rows, ${y.label.toLowerCase()} ${dirAll} as ${x.label.toLowerCase()} increases (r = ${overall.r.toFixed(2)}). But within each ${dim.label.toLowerCase()}, it ${dirIn} (r = ${within.r.toFixed(2)}). The overall pattern comes from differences between ${dim.label.toLowerCase()} groups, so decisions based on the total would point the wrong way.`,
    impact: clamp01(0.55 + Math.min(Math.abs(within.r - overall.r) / 2, 0.45)),
    p: within.p,
    chart: {
      type: "corr",
      caption: `Correlation of ${x.label.toLowerCase()} and ${y.label.toLowerCase()}`,
      items: [
        { label: "All rows", value: overall.r, highlight: true },
        ...within.perGroup
          .sort((a, b) => b.n - a.n)
          .slice(0, 7)
          .map((g) => ({ label: g.key, value: g.r, note: `${g.n} rows` })),
      ],
    },
    proof: {
      method: `Pearson correlation across all rows, compared with the pooled within-group correlation (each ${dim.label.toLowerCase()} centred on its own averages). The within-group p-value is corrected for every other test NEXUS ran.`,
      stats: [
        { label: "Overall r", value: overall.r.toFixed(2) },
        { label: "Within-group r", value: within.r.toFixed(2) },
        { label: "Groups agreeing", value: `${Math.round(within.agreeShare * 100)}% of rows` },
        { label: "p-value", value: formatP(within.p) },
      ],
      table: {
        columns: [dim.label, "Rows", "Correlation"],
        rows: within.perGroup.map((g) => [g.key, g.n.toLocaleString(), g.r.toFixed(2)]),
      },
    },
  };
}

// ============================================================
// DETECTOR: missing values that cluster in one segment
// ============================================================

function detectMissingClusters(ctx, pool) {
  const n = ctx.rows.length;
  for (const col of ctx.columns) {
    const missing = ctx.rows.map((r) => isMissing(r[col]));
    const rate = missing.filter(Boolean).length / n;
    if (rate < 0.02 || rate > 0.6) continue;

    for (const dim of ctx.dims) {
      if (dim.column === col) continue;
      const tally = new Map(); // level -> [rows, blanks]
      let rows = 0;
      let blanks = 0;
      for (let i = 0; i < n; i++) {
        const k = dim.keys[i];
        if (k === null) continue;
        const t = tally.get(k) || [0, 0];
        t[0]++;
        rows++;
        if (missing[i]) {
          t[1]++;
          blanks++;
        }
        tally.set(k, t);
      }
      for (const level of dim.levels) {
        const [inRows, inBlanks] = tally.get(level.key) || [0, 0];
        if (inRows < 10) continue;
        const a = proportionStats(inRows, inBlanks);
        const b = proportionStats(rows - inRows, blanks - inBlanks);
        const test = welch(a, b);
        if (!test) continue;
        const shareOfMissing = blanks ? inBlanks / blanks : 0;
        const meaningful = a.mean >= b.mean * 2.5 && a.mean - b.mean >= 0.1 && shareOfMissing >= 0.4;
        pool.add(test.p, meaningful ? () => missingFinding(ctx, col, dim, level, a, b, shareOfMissing, test) : null);
      }
    }
  }
}

function proportionStats(n, hits) {
  const mean = n ? hits / n : NaN;
  return { n, sum: hits, sumSq: hits, mean, variance: n > 1 ? (n / (n - 1)) * mean * (1 - mean) : 0 };
}

function missingFinding(ctx, col, dim, level, inside, outside, shareOfMissing, test) {
  const idx = [];
  ctx.rows.forEach((r, i) => {
    if (idx.length < 8 && dim.keys[i] === level.key && isMissing(r[col])) idx.push(i);
  });
  return {
    kind: "quality",
    tone: "quality",
    group: `${col}|missing`,
    headline: `${Math.round(shareOfMissing * 100)}% of missing “${prettify(col)}” values come from ${dim.label.toLowerCase()} “${level.key}”`,
    detail: `“${prettify(col)}” is blank in ${Math.round(inside.mean * 100)}% of “${level.key}” rows, against ${Math.round(outside.mean * 100)}% elsewhere. Missing data that clusters like this is usually a collection or integration problem — and any average of “${prettify(col)}” quietly under-represents “${level.key}”.`,
    impact: clamp01(0.4 + shareOfMissing * 0.5),
    p: test.p,
    chart: {
      type: "bars",
      format: "rate",
      caption: `Share of “${prettify(col)}” left blank`,
      items: [
        { label: level.key, value: inside.mean, highlight: true, note: `${inside.n} rows` },
        { label: "Everything else", value: outside.mean, note: `${outside.n} rows` },
      ],
    },
    proof: {
      method: `Compared the blank-value rate for “${prettify(col)}” inside “${level.key}” with all other rows (Welch's t-test on the missing indicator), corrected for every other test NEXUS ran.`,
      stats: [
        { label: `Blank in “${level.key}”`, value: formatMetricValue(inside.mean, "rate") },
        { label: "Blank elsewhere", value: formatMetricValue(outside.mean, "rate") },
        { label: "Share of all blanks", value: formatMetricValue(shareOfMissing, "rate") },
        { label: "p-value", value: formatP(test.p) },
      ],
      table: tableFromIndices(ctx, idx, [dim.column, col]),
    },
  };
}

// ============================================================
// DETECTOR: concentration (descriptive, all rows)
// ============================================================

function detectConcentration(ctx, rows) {
  const findings = [];
  let checks = 0;
  const analysis = ctx.analysis;
  const dimCols = [
    ...ctx.textColumns.filter((c) => !["empty", "constant"].includes(ctx.types[c])),
    ...(analysis.idColumns || []),
  ].filter((c) => (ctx.unique[c] ?? 0) >= 8 && (!ctx.time || c !== ctx.time.column));

  const sumMetrics = ctx.metrics.filter((m) => m.additive);
  if (!sumMetrics.length) return { findings, checks };

  for (const col of dimCols) {
    let best = null;
    for (const metric of sumMetrics) {
      checks++;
      const totals = new Map();
      let grand = 0;
      rows.forEach((r) => {
        const v = toNumber(r[metric.column]);
        if (!Number.isFinite(v) || v < 0 || isMissing(r[col])) return;
        const k = displayKey(r[col]);
        totals.set(k, (totals.get(k) || 0) + v);
        grand += v;
      });
      if (grand <= 0 || totals.size < 8) continue;
      const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1]);
      const top3 = (sorted[0][1] + sorted[1][1] + sorted[2][1]) / grand;
      const topFifthCount = Math.max(1, Math.round(sorted.length * 0.2));
      const topFifth = sorted.slice(0, topFifthCount).reduce((s, [, v]) => s + v, 0) / grand;
      const flagged = top3 >= 0.5 || (sorted.length >= 20 && topFifth >= 0.75);
      if (!flagged) continue;
      const strength = Math.max(top3, topFifth);
      if (!best || strength + metric.priority * 0.05 > best.strength + best.metric.priority * 0.05) {
        best = { metric, sorted, grand, top3, topFifth, topFifthCount, strength };
      }
    }
    if (best) findings.push(concentrationFinding(col, best));
  }
  return { findings, checks };
}

function concentrationFinding(col, { metric, sorted, grand, top3, topFifth, topFifthCount }) {
  const label = prettify(col);
  const m = metric.label.toLowerCase();
  const useTop3 = top3 >= 0.5;
  const top = sorted.slice(0, 7);
  const othersValue = grand - top.reduce((s, [, v]) => s + v, 0);
  let cumulative = 0;
  return {
    kind: "concentration",
    tone: "risk",
    group: `${col}|concentration`,
    headline: useTop3
      ? `Just 3 ${pluralize(label.toLowerCase())} account for ${Math.round(top3 * 100)}% of all ${m}`
      : `The top ${topFifthCount} ${pluralize(label.toLowerCase())} (20%) account for ${Math.round(topFifth * 100)}% of all ${m}`,
    detail: `“${sorted[0][0]}” alone is ${Math.round((sorted[0][1] / grand) * 100)}% of the total, across ${sorted.length.toLocaleString()} ${pluralize(label.toLowerCase())}. That's a dependency risk: losing one of the top few would move the whole business — and the long tail may be getting too little attention.`,
    impact: clamp01(useTop3 ? top3 : topFifth * 0.85),
    confidence: clamp01(0.7 + Math.min(sorted.length / 100, 0.25)),
    chart: {
      type: "share",
      caption: `Share of total ${m}`,
      items: [
        ...top.map(([k, v], i) => ({ label: k, share: v / grand, highlight: useTop3 ? i < 3 : i < topFifthCount })),
        ...(othersValue > 0 ? [{ label: `${(sorted.length - top.length).toLocaleString()} others`, share: othersValue / grand, muted: true }] : []),
      ],
    },
    proof: {
      method: `Summed ${m} for every ${label.toLowerCase()} across all ${sorted.length.toLocaleString()} values and ranked them. This is a direct calculation, not an estimate.`,
      stats: [
        { label: "Top 3 share", value: formatMetricValue(top3, "share") },
        { label: "Top 20% share", value: formatMetricValue(topFifth, "share") },
        { label: `Distinct ${pluralize(label.toLowerCase())}`, value: sorted.length.toLocaleString() },
        { label: `Total ${m}`, value: formatMetricValue(grand, metric.format) },
      ],
      table: {
        columns: [label, metric.label, "Share", "Cumulative"],
        rows: sorted.slice(0, 10).map(([k, v]) => {
          cumulative += v;
          return [k, formatMetricValue(v, metric.format), formatMetricValue(v / grand, "share"), formatMetricValue(cumulative / grand, "share")];
        }),
      },
    },
  };
}

// ============================================================
// DETECTOR: data-quality traps (descriptive, all rows)
// ============================================================

const PLACEHOLDER_TEXT = new Set(["unknown", "none", "-", "--", "?", "not available", "tbd", "tba", "test", "missing", "undefined", "#n/a", "n.a.", "nil", "x", "xx", "xxx", "placeholder", "default", "other/unknown"]);
const SENTINELS = [-1, -9, -99, -999, -9999, 99, 999, 9999, 99999, 999999];
const NONNEG_RE = /(age|quantity|qty|units|price|count|duration|weight|height|stock|inventory|visits|sessions|clicks|impressions|views|salary|tenure)/i;
const ZERO_SUSPECT_RE = /(age|price|salary|income|weight|height|rating|score)/i;

function detectQuality(ctx, rows) {
  const findings = [];
  let checks = 0;
  const n = rows.length;
  const analysis = ctx.analysis;
  const textCols = [...ctx.textColumns, ...(analysis.binaryColumns || [])].filter(
    (c) => !["empty", "constant"].includes(ctx.types[c])
  );

  // ---- label variants: "New York" / "new york " / "NY" / "Calfornia" ----
  for (const col of textCols) {
    checks++;
    const counts = new Map();
    rows.forEach((r) => {
      const v = r[col];
      if (isMissing(v) || typeof v !== "string") return;
      counts.set(v, (counts.get(v) || 0) + 1);
    });
    if (counts.size < 2 || counts.size > 300) continue;
    const groups = labelVariantGroups([...counts.keys()]);
    if (!groups.length) continue;
    const affected = groups.reduce((s, g) => s + g.reduce((t, l) => t + counts.get(l), 0), 0);
    const example = groups[0].map((l) => `“${l}”`).join(", ");
    findings.push({
      kind: "quality",
      tone: "quality",
      group: `${col}|variants`,
      headline: `“${prettify(col)}” has ${groups.length === 1 ? "a value" : `${groups.length} values`} spelled more than one way`,
      detail: `${example} are counted as different ${prettify(col).toLowerCase()} values. Every breakdown by “${prettify(col)}” — including the ones in this report — splits these rows apart. Merge them before trusting per-${prettify(col).toLowerCase()} numbers.`,
      impact: clamp01(0.35 + Math.min(affected / n, 1) * 0.5),
      confidence: 0.85,
      chart: {
        type: "bars",
        format: "number",
        caption: "Rows per spelling",
        items: groups.slice(0, 3).flatMap((g) => g.map((l) => ({ label: l, value: counts.get(l), highlight: true }))).slice(0, 8),
      },
      proof: {
        method: "Compared every distinct label after ignoring case, spacing and punctuation, checked for one-letter typos, and matched abbreviations against initials (e.g. NY ↔ New York).",
        stats: [
          { label: "Variant groups", value: String(groups.length) },
          { label: "Rows affected", value: affected.toLocaleString() },
        ],
        table: {
          columns: ["Variants that look like the same value", "Rows"],
          rows: groups.slice(0, 8).map((g) => [g.map((l) => `“${l}”`).join("  ·  "), g.reduce((t, l) => t + counts.get(l), 0).toLocaleString()]),
        },
      },
    });
  }

  // ---- placeholder text posing as a real category ----
  for (const col of textCols) {
    checks++;
    const counts = new Map();
    rows.forEach((r) => {
      const v = r[col];
      if (typeof v !== "string") return;
      const k = v.trim().toLowerCase();
      if (PLACEHOLDER_TEXT.has(k)) counts.set(v.trim(), (counts.get(v.trim()) || 0) + 1);
    });
    const total = [...counts.values()].reduce((a, b) => a + b, 0);
    if (total < 3 || total / n < 0.02) continue;
    findings.push(placeholderFinding(ctx, rows, col, [...counts.keys()], total, "text"));
  }

  // ---- sentinel numbers (999, -1…) and suspicious zeros ----
  for (const col of analysis.numericColumns || []) {
    checks++;
    const values = rows.map((r) => toNumber(r[col]));
    const finite = values.filter(Number.isFinite);
    if (finite.length < 20) continue;
    const freq = new Map();
    finite.forEach((v) => freq.set(v, (freq.get(v) || 0) + 1));

    const flagged = [];
    for (const s of SENTINELS) {
      const c = freq.get(s) || 0;
      if (c < 3 || c / finite.length < 0.01) continue;
      const others = finite.filter((v) => v !== s);
      if (!others.length) continue;
      const lo = quantile(others, 0.01);
      const hi = quantile(others, 0.99);
      if (s > hi * 3 || (s < 0 && lo >= 0)) flagged.push(s);
    }
    const zeros = freq.get(0) || 0;
    if (ZERO_SUSPECT_RE.test(col) && zeros >= 3 && zeros / finite.length >= 0.03) {
      const nonZero = finite.filter((v) => v !== 0);
      if (nonZero.length && Math.min(...nonZero) >= 1 && median(nonZero) > 5) flagged.push(0);
    }
    if (!flagged.length) continue;
    const total = flagged.reduce((s, v) => s + (freq.get(v) || 0), 0);
    findings.push(placeholderFinding(ctx, rows, col, flagged, total, "number"));
  }

  // ---- impossible values ----
  for (const col of analysis.numericColumns || []) {
    checks++;
    const issues = [];
    const values = rows.map((r) => toNumber(r[col]));
    const bad = [];
    values.forEach((v, i) => {
      if (!Number.isFinite(v)) return;
      let why = null;
      if (SENTINELS.includes(v)) return; // reported as a placeholder instead
      if (NONNEG_RE.test(col) && v < 0) why = "negative";
      else if (/age/i.test(col) && !/(stage|page|usage|average|percentage|mileage|voltage|wage)/i.test(col) && v > 120) why = "over 120";
      else if (/(percent|pct|%)/i.test(col) && (v > 100 || v < 0)) why = "outside 0–100";
      if (why) {
        bad.push(i);
        if (!issues.includes(why)) issues.push(why);
      }
    });
    if (bad.length < 1) continue;
    findings.push({
      kind: "quality",
      tone: "quality",
      group: `${col}|impossible`,
      headline: `${bad.length.toLocaleString()} “${prettify(col)}” value${bad.length === 1 ? " is" : "s are"} impossible (${issues.join(", ")})`,
      detail: `A ${prettify(col).toLowerCase()} can't be ${issues.join(" or ")}. These are almost certainly entry or export errors, and they distort every average and total that uses “${prettify(col)}”.`,
      impact: clamp01(0.4 + Math.min((bad.length / n) * 5, 0.5)),
      confidence: 0.9,
      chart: null,
      proof: {
        method: `Checked every value of “${prettify(col)}” against the range a ${prettify(col).toLowerCase()} can physically take.`,
        stats: [
          { label: "Impossible values", value: bad.length.toLocaleString() },
          { label: "Share of rows", value: formatMetricValue(bad.length / n, "share") },
        ],
        table: tableFromIndices(ctx, bad.slice(0, 8), [col], rows),
      },
    });
  }

  // ---- dates in the future / implausibly old ----
  for (const col of ctx.realDates) {
    checks++;
    const now = Date.now() + 86400000;
    const bad = [];
    rows.forEach((r, i) => {
      const t = parseDate(r[col]);
      if (t !== null && (t > now || t < Date.UTC(1900, 0, 1))) bad.push(i);
    });
    if (!bad.length || /(due|expir|end|deadline|renewal|forecast|planned|scheduled)/i.test(col)) continue;
    findings.push({
      kind: "quality",
      tone: "quality",
      group: `${col}|dates`,
      headline: `${bad.length.toLocaleString()} “${prettify(col)}” date${bad.length === 1 ? " is" : "s are"} in the future or before 1900`,
      detail: `These rows will land in the wrong period in every time-based chart and trend. Often a day/month swap or a default date from another system.`,
      impact: clamp01(0.35 + Math.min((bad.length / n) * 5, 0.5)),
      confidence: 0.85,
      chart: null,
      proof: {
        method: `Checked every “${prettify(col)}” value against today's date and 1 Jan 1900.`,
        stats: [{ label: "Out-of-range dates", value: bad.length.toLocaleString() }],
        table: tableFromIndices(ctx, bad.slice(0, 8), [col], rows),
      },
    });
  }

  // ---- near-duplicates: same record, different ID / spacing / case ----
  checks++;
  const ids = new Set(analysis.idColumns || []);
  const contentCols = ctx.columns.filter((c) => !ids.has(c));
  if (ids.size > 0 && contentCols.length >= 3) {
    const seen = new Map();
    const dupes = [];
    rows.forEach((r, i) => {
      const sig = contentCols.map((c) => (isMissing(r[c]) ? "" : String(r[c]).trim().toLowerCase().replace(/\s+/g, " "))).join("\u0001");
      if (seen.has(sig)) dupes.push([seen.get(sig), i]);
      else seen.set(sig, i);
    });
    const uniqueShare = seen.size / n;
    // If many rows naturally repeat (few columns, low variety), this isn't a signal.
    if (dupes.length >= 2 && uniqueShare >= 0.7 && dupes.length / n <= 0.3) {
      const idCol = [...ids][0];
      findings.push({
        kind: "quality",
        tone: "quality",
        group: "near-duplicates",
        headline: `${dupes.length.toLocaleString()} rows look like duplicates hiding behind a different ${prettify(idCol)}`,
        detail: `Apart from the ID, these rows match another row exactly. Exact-duplicate checks miss them because the ID differs — they're often the same order or customer entered twice, and they inflate totals.`,
        impact: clamp01(0.4 + Math.min((dupes.length / n) * 4, 0.5)),
        confidence: 0.75,
        chart: null,
        proof: {
          method: `Compared every row on all columns except ID columns (${[...ids].map(prettify).join(", ")}), ignoring case and extra spaces.`,
          stats: [
            { label: "Duplicate rows", value: dupes.length.toLocaleString() },
            { label: "Share of rows", value: formatMetricValue(dupes.length / n, "share") },
          ],
          table: tableFromIndices(ctx, dupes.slice(0, 4).flat(), ctx.columns.slice(0, 6), rows),
        },
      });
    }
  }

  return { findings, checks };
}

function placeholderFinding(ctx, rows, col, values, total, mode) {
  const idx = [];
  rows.forEach((r, i) => {
    if (idx.length >= 8) return;
    const v = r[col];
    const match =
      mode === "text"
        ? typeof v === "string" && values.includes(v.trim())
        : values.includes(toNumber(v));
    if (match) idx.push(i);
  });
  const shown = values.map((v) => `“${v}”`).join(", ");
  return {
    kind: "quality",
    tone: "quality",
    group: `${col}|placeholder`,
    headline: `${total.toLocaleString()} “${prettify(col)}” values are placeholders (${shown}), not real data`,
    detail:
      mode === "text"
        ? `${shown} ${values.length === 1 ? "is" : "are"} being treated as a real ${prettify(col).toLowerCase()}, so it shows up as its own group in every breakdown. Treat ${values.length === 1 ? "it" : "them"} as missing instead.`
        : `${shown} ${values.length === 1 ? "is" : "are"} a common code for “unknown”, but here ${values.length === 1 ? "it is" : "they are"} being averaged as a real ${prettify(col).toLowerCase()}. Every average and total that uses “${prettify(col)}” is skewed.`,
    impact: clamp01(0.4 + Math.min((total / rows.length) * 3, 0.5)),
    confidence: mode === "text" ? 0.85 : 0.75,
    chart: null,
    proof: {
      method:
        mode === "text"
          ? "Matched category labels against common placeholder text (unknown, none, -, TBD…)."
          : "Looked for codes commonly used for “unknown” (999, -1, 0 in columns that can't be zero…) that sit far outside the column's real range.",
      stats: [
        { label: "Placeholder rows", value: total.toLocaleString() },
        { label: "Share of rows", value: formatMetricValue(total / rows.length, "share") },
      ],
      table: tableFromIndices(ctx, idx, [col], rows),
    },
  };
}

function labelVariantGroups(labels) {
  const canon = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const byCanon = new Map();
  labels.forEach((l) => {
    const c = canon(l);
    if (!c) return;
    if (!byCanon.has(c)) byCanon.set(c, []);
    byCanon.get(c).push(l);
  });

  // Union-find over canonical forms: typos and abbreviations join groups.
  const keys = [...byCanon.keys()];
  const parent = new Map(keys.map((k) => [k, k]));
  const find = (k) => (parent.get(k) === k ? k : (parent.set(k, find(parent.get(k))), parent.get(k)));
  const union = (a, b) => parent.set(find(a), find(b));

  const initials = new Map();
  labels.forEach((l) => {
    const words = l.trim().split(/[\s\-_.]+/).filter(Boolean);
    if (words.length >= 2) initials.set(words.map((w) => w[0]).join("").toLowerCase(), canon(l));
  });

  for (let i = 0; i < keys.length; i++) {
    const a = keys[i];
    // Abbreviation: "NY" ↔ "New York"
    const original = byCanon.get(a)[0].trim();
    if (/^[A-Z]{2,4}$/.test(original) && initials.has(a) && initials.get(a) !== a) union(a, initials.get(a));
    // One-letter typo, only for longer words so "Mon"/"Man" don't merge.
    if (a.length < 6 || /\d/.test(a)) continue;
    for (let j = i + 1; j < keys.length; j++) {
      const b = keys[j];
      if (b.length < 6 || /\d/.test(b) || Math.abs(a.length - b.length) > 1) continue;
      if (editDistanceAtMostOne(a, b)) union(a, b);
    }
  }

  const groups = new Map();
  keys.forEach((k) => {
    const root = find(k);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(...byCanon.get(k));
  });
  return [...groups.values()].filter((g) => g.length > 1);
}

function editDistanceAtMostOne(a, b) {
  if (a === b) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else {
      i++;
      j++;
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

// ============================================================
// RANKING & DEDUPLICATION
// ============================================================

const KIND_WEIGHT = {
  divergence: 1.15,
  simpson: 1.1,
  shift: 1.05,
  segment: 1,
  concentration: 0.95,
  quality: 0.9,
  spike: 0.8,
};

// One finding per group key; for segments, the same group standing out on
// several correlated metrics becomes one finding that mentions the others.
function dedupe(input) {
  // When one level stands out, every other level looks different "from the
  // rest" too (Alpha is pricier, so Beta/Gamma/Delta look cheaper). Keep only
  // the strongest level per (dimension, metric).
  const bestPair = new Map();
  for (const f of input) {
    if (!f.pair) continue;
    const prev = bestPair.get(f.pair);
    if (!prev || strength(f) > strength(prev)) bestPair.set(f.pair, f);
  }
  const findings = input.filter((f) => !f.pair || bestPair.get(f.pair) === f);

  const byGroup = new Map();
  for (const f of findings) {
    const prev = byGroup.get(f.group);
    if (!prev) {
      byGroup.set(f.group, { ...f, related: [] });
      continue;
    }
    const [keep, drop] = strength(f) > strength(prev) ? [{ ...f, related: prev.related }, prev] : [prev, f];
    keep.related.push(drop.chart?.caption || drop.headline);
    byGroup.set(f.group, keep);
  }
  return [...byGroup.values()].map((f) => {
    if (f.kind === "segment" && f.related.length) {
      const extra = f.related.map((c) => c.replace(/^Average /, "").replace(/ by .*$/, "")).slice(0, 3);
      return { ...f, detail: `${f.detail} The same group also stands out on ${extra.join(", ")}.` };
    }
    if (f.kind === "spike" && f.related.length) {
      const extra = f.related.map((c) => c.replace(/^(Total|Average) /, "").replace(/ per .*$/, "")).slice(0, 3);
      const list = extra.join(", ");
      return { ...f, detail: `${f.detail} ${list.charAt(0).toUpperCase() + list.slice(1)} also spiked in the same period.` };
    }
    return f;
  });
}

function strength(f) {
  return f.impact * (f.confidence ?? 1);
}

function rank(findings) {
  const scored = findings.map((f) => {
    const confidence = f.confidence ?? confidenceFromQ(f.q, f.p);
    return { ...f, confidence, score: f.impact * confidence * (KIND_WEIGHT[f.kind] || 1) };
  });
  scored.sort((a, b) => b.score - a.score);

  // Light diversity: each repeat of a kind counts a little less, so the top
  // ten isn't nine near-identical segment findings.
  const seen = {};
  const diversified = scored.map((f) => {
    const k = (seen[f.kind] = (seen[f.kind] || 0) + 1);
    return { ...f, rankScore: f.score * Math.pow(0.88, k - 1) };
  });
  diversified.sort((a, b) => b.rankScore - a.rankScore);
  return diversified.map((f, i) => ({ ...f, id: `${f.kind}-${i}`, rank: i + 1 }));
}

function confidenceFromQ(q, p) {
  const v = q ?? p ?? 0.05;
  // q = 0.05 → ~0.6, q = 0.001 → ~0.95
  return clamp01(0.6 + (Math.log10(0.05 / Math.max(v, 1e-12)) / 4) * 0.4);
}

// ============================================================
// TEST POOL — Benjamini–Hochberg across every test run
// ============================================================

class TestPool {
  constructor() {
    this.tests = [];
  }
  get size() {
    return this.tests.length;
  }
  add(p, build) {
    if (!Number.isFinite(p)) return;
    this.tests.push({ p: Math.min(Math.max(p, 0), 1), build });
  }
  resolve(alpha) {
    const m = this.tests.length;
    if (!m) return [];
    const order = this.tests.map((t, i) => i).sort((a, b) => this.tests[a].p - this.tests[b].p);
    const q = new Array(m);
    let running = 1;
    for (let r = m - 1; r >= 0; r--) {
      const i = order[r];
      running = Math.min(running, (this.tests[i].p * m) / (r + 1));
      q[i] = running;
    }
    const out = [];
    this.tests.forEach((t, i) => {
      if (q[i] <= alpha && t.build) {
        const f = t.build();
        if (f) out.push({ ...f, q: q[i] });
      }
    });
    return out;
  }
}

// ============================================================
// STATISTICS
// ============================================================

function summarize(values) {
  let n = 0;
  let sum = 0;
  let sumSq = 0;
  for (const v of values) {
    if (!Number.isFinite(v)) continue;
    n++;
    sum += v;
    sumSq += v * v;
  }
  const mean = n ? sum / n : NaN;
  const variance = n > 1 ? Math.max(0, (sumSq - n * mean * mean) / (n - 1)) : 0;
  return { n, sum, sumSq, mean, variance };
}

function subtract(total, part) {
  const n = total.n - part.n;
  const sum = total.sum - part.sum;
  const sumSq = total.sumSq - part.sumSq;
  const mean = n ? sum / n : NaN;
  const variance = n > 1 ? Math.max(0, (sumSq - n * mean * mean) / (n - 1)) : 0;
  return { n, sum, sumSq, mean, variance };
}

function welch(a, b) {
  if (a.n < 2 || b.n < 2) return null;
  const va = a.variance / a.n;
  const vb = b.variance / b.n;
  const se = Math.sqrt(va + vb);
  if (!(se > 0)) return null;
  const t = (a.mean - b.mean) / se;
  const df = ((va + vb) ** 2) / ((va ** 2) / (a.n - 1) + (vb ** 2) / (b.n - 1));
  return { t, df, p: tTwoSided(t, df) };
}

function cohensD(a, b) {
  const pooled = Math.sqrt(((a.n - 1) * a.variance + (b.n - 1) * b.variance) / Math.max(1, a.n + b.n - 2));
  return pooled > 0 ? (a.mean - b.mean) / pooled : 0;
}

function pearson(xs, ys) {
  const n = xs.length;
  if (n < 3) return null;
  const mx = avg(xs);
  const my = avg(ys);
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  if (!(sxx > 0 && syy > 0)) return null;
  return { r: sxy / Math.sqrt(sxx * syy), n };
}

// Least-squares slope over the period index, with a t-test on the slope.
function slope(values) {
  const pts = values.map((v, i) => [i, v]).filter(([, v]) => Number.isFinite(v));
  const n = pts.length;
  if (n < 6) return null;
  const mx = avg(pts.map((p) => p[0]));
  const my = avg(pts.map((p) => p[1]));
  let sxy = 0;
  let sxx = 0;
  pts.forEach(([x, y]) => {
    sxy += (x - mx) * (y - my);
    sxx += (x - mx) ** 2;
  });
  if (!(sxx > 0)) return null;
  const b = sxy / sxx;
  const a = my - b * mx;
  const sse = pts.reduce((s, [x, y]) => s + (y - (a + b * x)) ** 2, 0);
  const se = Math.sqrt(sse / (n - 2) / sxx);
  if (!(se > 0)) return b === 0 ? null : { slope: b, p: 0 };
  return { slope: b, p: tTwoSided(b / se, n - 2) };
}

function linearSSE(values) {
  const pts = values.map((v, i) => [i, v]).filter(([, v]) => Number.isFinite(v));
  const mx = avg(pts.map((p) => p[0]));
  const my = avg(pts.map((p) => p[1]));
  let sxy = 0;
  let sxx = 0;
  pts.forEach(([x, y]) => {
    sxy += (x - mx) * (y - my);
    sxx += (x - mx) ** 2;
  });
  const b = sxx > 0 ? sxy / sxx : 0;
  const a = my - b * mx;
  return pts.reduce((s, [x, y]) => s + (y - (a + b * x)) ** 2, 0);
}

function sumSq(values) {
  const m = avg(values);
  return values.reduce((s, v) => s + (v - m) ** 2, 0);
}

function halfChange(values) {
  const finite = values.map((v) => (Number.isFinite(v) ? v : NaN));
  const mid = Math.floor(finite.length / 2);
  const a = avg(finite.slice(0, mid).filter(Number.isFinite));
  const b = avg(finite.slice(mid).filter(Number.isFinite));
  return a > 0 ? b / a - 1 : NaN;
}

// Display-only smoothing (centred 3-period mean); tests use raw values.
function smooth(values) {
  return values.map((v, i) => {
    const w = [values[i - 1], v, values[i + 1]].filter(Number.isFinite);
    return Number.isFinite(v) && w.length ? avg(w) : NaN;
  });
}

function indexSeries(values) {
  const mid = Math.floor(values.length / 2);
  const base = avg(values.slice(0, mid).filter(Number.isFinite));
  return values.map((v) => (Number.isFinite(v) && base ? (v / base) * 100 : NaN));
}

// Two-sided p-value of Student's t.
function tTwoSided(t, df) {
  if (!Number.isFinite(t)) return 0;
  if (!(df > 0)) return 1;
  return incompleteBeta(df / (df + t * t), df / 2, 0.5);
}

function normalCdf(z) {
  // Abramowitz & Stegun 7.1.26
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return 0.5 * (1 + sign * y);
}

function incompleteBeta(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? (bt * betaCF(x, a, b)) / a : 1 - (bt * betaCF(1 - x, b, a)) / b;
}

function betaCF(x, a, b) {
  const EPS = 3e-14;
  const FPMIN = 1e-300;
  let c = 1;
  let d = 1 - ((a + b) * x) / (a + 1);
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

function logGamma(z) {
  const g = [76.18009172947146, -86.50532032941678, 24.01409824083091, -1.231739572450155, 0.001208650973866179, -0.000005395239384953];
  let x = z;
  let y = z;
  let tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.00000000019;
  for (const c of g) ser += c / ++y;
  return -tmp + Math.log((2.50662827463 * ser) / x);
}

function median(values) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return NaN;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

function quantile(values, q) {
  const v = [...values].sort((a, b) => a - b);
  return v[Math.min(v.length - 1, Math.max(0, Math.floor(q * (v.length - 1))))];
}

function neighbours(values, i, radius) {
  const out = [];
  for (let j = Math.max(0, i - radius); j <= Math.min(values.length - 1, i + radius); j++) {
    if (j !== i) out.push(values[j]);
  }
  return out;
}

function avg(values) {
  if (!values.length) return NaN;
  let s = 0;
  for (const v of values) s += v;
  return s / values.length;
}

function clamp01(v) {
  return Math.min(1, Math.max(0, v));
}

function formatP(p) {
  if (p < 0.0001) return "< 0.0001";
  return p < 0.01 ? p.toFixed(4) : p.toFixed(3);
}

// ============================================================
// EVIDENCE TABLES
// ============================================================

function groupValues(dim, metric) {
  const map = new Map();
  dim.keys.forEach((k, i) => {
    if (k === null) return;
    const v = metric.values[i];
    if (!Number.isFinite(v)) return;
    if (!map.has(k)) map.set(k, { key: k, values: [], indices: [] });
    const g = map.get(k);
    g.values.push(v);
    g.indices.push(i);
  });
  return [...map.values()]
    .map((g) => ({ ...g, stats: summarize(g.values) }))
    .sort((a, b) => b.stats.n - a.stats.n);
}

// The rows most responsible for a finding, so people can check them in
// their own file.
function evidenceRows(ctx, indices, focus, metric, highestFirst) {
  const sorted = [...indices]
    .filter((i) => Number.isFinite(metric.values[i]))
    .sort((a, b) => (highestFirst ? metric.values[b] - metric.values[a] : metric.values[a] - metric.values[b]))
    .slice(0, 6);
  return tableFromIndices(ctx, sorted, focus);
}

function tableFromIndices(ctx, indices, focus, rows = ctx.rows) {
  if (!indices.length) return null;
  // Indices into the test sample map back to the row in the user's file.
  const fileRow = (i) => (rows === ctx.rows && ctx.sampleIndex ? ctx.sampleIndex[i] : i) + 1;
  const extra = ctx.columns.filter((c) => !focus.includes(c)).slice(0, Math.max(0, 5 - focus.length));
  const cols = [...focus, ...extra];
  return {
    columns: ["Row", ...cols.map(prettify)],
    rows: indices.map((i) => [String(fileRow(i)), ...cols.map((c) => displayCell(rows[i]?.[c]))]),
    highlightColumns: focus.map((_, k) => k + 1),
    caption: "Row numbers count data rows in your file, starting at 1 below the header.",
  };
}

function rowsInBucket(ctx, bucket) {
  const out = [];
  ctx.time.rowBucket.forEach((b, i) => b === bucket && out.push(i));
  return out;
}

// ============================================================
// VALUE HELPERS
// ============================================================

function isMissing(v) {
  if (v === null || v === undefined) return true;
  if (typeof v === "number") return Number.isNaN(v);
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    return s === "" || s === "null" || s === "undefined" || s === "n/a" || s === "na" || s === "nan";
  }
  return false;
}

function toNumber(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v !== "string") return NaN;
  const s = v.replace(/[,$€£₹%\s]/g, "");
  if (!s) return NaN;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

function flagKey(v) {
  return String(v).trim().toLowerCase();
}

function displayKey(v) {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).trim();
}

function displayCell(v) {
  if (isMissing(v)) return "—";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100);
  return String(v);
}

function parseDate(v) {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.getTime();
  if (typeof v === "number") {
    if (Number.isInteger(v) && v >= 1900 && v <= 2100) return Date.UTC(v, 0, 1);
    if (v > 1e11 && v < 1e13) return v;
    if (v > 1e9 && v < 1e10) return v * 1000;
    return null;
  }
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s) return null;
  if (/^\d{4}$/.test(s)) return Date.UTC(Number(s), 0, 1);
  if (/^\d+(\.\d+)?$/.test(s)) return null;
  // Date.parse is very lenient ("CUST-100" parses as the year 100), so only
  // accept strings shaped like dates: a recognisable numeric date, and no
  // letters other than month/day names and time-zone markers.
  if (!/\d{4}|\d{1,2}[/.-]\d{1,2}[/.-]\d{2}/.test(s)) return null;
  const letters = s
    .toLowerCase()
    .replace(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b/g, "")
    .replace(/\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\b/g, "")
    .replace(/\b(am|pm|utc|gmt|z|t)\b|(?<=\d)(t|z)(?=\d|$)/g, "");
  if (/[a-z]/.test(letters)) return null;
  const t = Date.parse(s);
  if (Number.isNaN(t)) return null;
  const year = new Date(t).getUTCFullYear();
  return year >= 1000 && year <= 3000 ? t : null;
}

function bucketStart(t, unit) {
  const d = new Date(t);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  if (unit === "year") return Date.UTC(y, 0, 1);
  if (unit === "month") return Date.UTC(y, m, 1);
  const day = Date.UTC(y, m, d.getUTCDate());
  if (unit === "day") return day;
  const weekday = (d.getUTCDay() + 6) % 7; // Monday = 0
  return day - weekday * 86400000;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function bucketLabel(t, unit) {
  const d = new Date(t);
  if (unit === "year") return String(d.getUTCFullYear());
  if (unit === "month") return `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}${unit === "week" ? "" : ""}`;
}

function looksLikeRowIndex(values) {
  if (!values.every(Number.isInteger)) return false;
  if (new Set(values).size !== values.length) return false;
  let ascending = 0;
  for (let i = 1; i < values.length; i++) if (values[i] > values[i - 1]) ascending++;
  return ascending / (values.length - 1) > 0.95;
}

function strideIndices(length, max) {
  const step = length / max;
  const out = [];
  for (let i = 0; i < max; i++) out.push(Math.floor(i * step));
  return out;
}

function prettify(col) {
  const s = String(col)
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function pluralize(word) {
  if (/(s|x|ch|sh)$/.test(word)) return `${word}es`;
  if (/[^aeiou]y$/.test(word)) return `${word.slice(0, -1)}ies`;
  return `${word}s`;
}
