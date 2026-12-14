import { useMemo, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  Activity,
  AlertTriangle,
  ChevronDown,
  GitCompareArrows,
  Layers,
  PieChart,
  ShieldAlert,
  Sparkles,
  TrendingDown,
  TrendingUp,
  Zap,
} from "lucide-react";

import { formatMetricValue } from "../insightEngine";

const KIND_LABEL = {
  segment: "Hidden segment",
  divergence: "Diverging trend",
  concentration: "Concentration risk",
  shift: "Lasting shift",
  spike: "Anomaly",
  simpson: "Misleading total",
  quality: "Data quality",
};

const KIND_ICON = {
  segment: Layers,
  divergence: GitCompareArrows,
  concentration: PieChart,
  shift: Activity,
  spike: Zap,
  simpson: AlertTriangle,
  quality: ShieldAlert,
};

const FILTERS = [
  { key: "all", label: "All" },
  { key: "risk", label: "Risks" },
  { key: "opportunity", label: "Opportunities" },
  { key: "quality", label: "Data quality" },
  { key: "info", label: "Signals" },
];

const INITIAL_VISIBLE = 6;

export default function WhatYouMissed({ result }) {
  const [filter, setFilter] = useState("all");
  const [showAll, setShowAll] = useState(false);

  const findings = useMemo(() => result?.findings ?? [], [result]);
  const counts = useMemo(() => {
    const c = { all: findings.length };
    findings.forEach((f) => (c[f.tone] = (c[f.tone] || 0) + 1));
    return c;
  }, [findings]);

  if (!result) return null;

  const filtered = filter === "all" ? findings : findings.filter((f) => f.tone === filter);
  const visible = showAll ? filtered : filtered.slice(0, INITIAL_VISIBLE);

  return (
    <motion.section
      className="missed-section"
      initial={{ opacity: 0, y: 50 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, amount: 0.08 }}
      transition={{ duration: 0.7 }}
    >
      <div className="missed-header">
        <div>
          <div className="missed-eyebrow">
            <span className="eyebrow-line" />
            <span>WHAT YOU MISSED</span>
          </div>

          <h2>
            Hidden in
            <br />
            <span>plain sight.</span>
          </h2>

          <p>
            NEXUS ran {result.checks.toLocaleString()} checks across every column, group and
            time period in your data. {findings.length > 0
              ? `These ${findings.length} findings held up after correcting for all of them — everything else was filtered out as noise.`
              : "Nothing held up after correcting for all of them."}
          </p>
        </div>

        <div className="missed-status">
          <span className="missed-status-dot" />
          <span>
            {result.checks.toLocaleString()} CHECKS · {findings.length} FOUND
          </span>
        </div>
      </div>

      {findings.length === 0 ? (
        <div className="missed-empty">
          <Sparkles size={20} />
          <div>
            <strong>No hidden issues found.</strong>
            <p>
              No segment, trend, concentration or data-quality check stood out once NEXUS accounted
              for chance. That's a good sign — your headline numbers aren't hiding anything obvious.
            </p>
          </div>
        </div>
      ) : (
        <>
          <div className="missed-filters" role="tablist" aria-label="Filter findings">
            {FILTERS.filter((f) => f.key === "all" || counts[f.key]).map((f) => (
              <button
                key={f.key}
                role="tab"
                aria-selected={filter === f.key}
                className={`missed-filter ${filter === f.key ? "is-active" : ""} tone-${f.key}`}
                onClick={() => {
                  setFilter(f.key);
                  setShowAll(false);
                }}
              >
                {f.label}
                <span>{counts[f.key] || 0}</span>
              </button>
            ))}
          </div>

          <div className="missed-grid">
            <AnimatePresence mode="popLayout">
              {visible.map((finding, index) => (
                <FindingCard
                  key={finding.id}
                  finding={finding}
                  index={index}
                  featured={index === 0 && filter === "all"}
                />
              ))}
            </AnimatePresence>
          </div>

          {filtered.length > INITIAL_VISIBLE && (
            <button className="missed-more" onClick={() => setShowAll((v) => !v)}>
              {showAll ? "Show fewer" : `Show all ${filtered.length} findings`}
              <ChevronDown size={15} className={showAll ? "is-flipped" : ""} />
            </button>
          )}

          {result.sampled && (
            <p className="missed-footnote">
              Statistical tests used an evenly spaced sample of {result.rowsAnalysed.toLocaleString()} of
              your {result.totalRows.toLocaleString()} rows. Concentration and data-quality checks used every row.
            </p>
          )}
        </>
      )}
    </motion.section>
  );
}

// ============================================================
// CARD
// ============================================================

function FindingCard({ finding, index, featured }) {
  const [open, setOpen] = useState(false);
  const Icon = toneIcon(finding);

  return (
    <motion.article
      layout
      className={`missed-card tone-${finding.tone} ${featured ? "is-featured" : ""} ${open ? "is-proof-open" : ""}`}
      initial={{ opacity: 0, y: 24, rotateX: -18, transformPerspective: 900 }}
      animate={{ opacity: 1, y: 0, rotateX: 0 }}
      exit={{ opacity: 0, scale: 0.97 }}
      transition={{ duration: 0.45, delay: Math.min(index, 6) * 0.06 }}
    >
      <div className="missed-card-top">
        <span className="missed-rank">{String(finding.rank).padStart(2, "0")}</span>
        <span className="missed-kind">
          <Icon size={13} />
          {KIND_LABEL[finding.kind] || "Finding"}
        </span>
      </div>

      <div className="missed-card-body">
        <div className="missed-copy">
          <h3>{finding.headline}</h3>
          <p>{finding.detail}</p>
        </div>

        {finding.chart && (
          <div className="missed-chart">
            <FindingChart chart={finding.chart} />
            {finding.chart.caption && <span className="missed-chart-caption">{finding.chart.caption}</span>}
          </div>
        )}
      </div>

      <div className="missed-card-footer">
        <Meter label="Impact" value={finding.impact} />
        <Meter label="Confidence" value={finding.confidence} />
        <button
          className="missed-proof-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? "Hide proof" : "Show proof"}
          <ChevronDown size={14} className={open ? "is-flipped" : ""} />
        </button>
      </div>

      <AnimatePresence initial={false}>
        {open && finding.proof && (
          <motion.div
            className="missed-proof"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
          >
            <Proof proof={finding.proof} />
          </motion.div>
        )}
      </AnimatePresence>
    </motion.article>
  );
}

function toneIcon(finding) {
  if (finding.kind === "segment" || finding.kind === "divergence" || finding.kind === "shift") {
    return finding.tone === "opportunity" ? TrendingUp : finding.tone === "risk" ? TrendingDown : KIND_ICON[finding.kind];
  }
  return KIND_ICON[finding.kind] || Sparkles;
}

function Meter({ label, value }) {
  const pct = Math.round((value ?? 0) * 100);
  return (
    <div className="missed-meter" title={`${label}: ${pct}/100`}>
      <span>{label}</span>
      <div className="missed-meter-track">
        <motion.div
          className="missed-meter-fill"
          initial={{ width: 0 }}
          whileInView={{ width: `${pct}%` }}
          viewport={{ once: true }}
          transition={{ duration: 0.9, ease: [0.16, 1, 0.3, 1] }}
        />
      </div>
    </div>
  );
}

function Proof({ proof }) {
  return (
    <div className="missed-proof-inner">
      <p className="missed-proof-method">{proof.method}</p>

      {proof.stats?.length > 0 && (
        <dl className="missed-proof-stats">
          {proof.stats.map((s) => (
            <div key={s.label}>
              <dt>{s.label}</dt>
              <dd>{s.value}</dd>
            </div>
          ))}
        </dl>
      )}

      {proof.table && (
        <div className="missed-proof-table-wrap">
          <table className="missed-proof-table">
            <thead>
              <tr>
                {proof.table.columns.map((c, i) => (
                  <th key={i} className={proof.table.highlightColumns?.includes(i) ? "is-focus" : ""}>
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {proof.table.rows.map((row, r) => (
                <tr key={r} className={proof.table.highlightFrom !== undefined && r >= proof.table.highlightFrom ? "is-after" : ""}>
                  {row.map((cell, i) => (
                    <td key={i} className={proof.table.highlightColumns?.includes(i) ? "is-focus" : ""}>
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {proof.table.caption && <span className="missed-proof-caption">{proof.table.caption}</span>}
        </div>
      )}
    </div>
  );
}

// ============================================================
// CHARTS — small, dependency-free
// ============================================================

function FindingChart({ chart }) {
  if (chart.type === "bars") return <BarsChart chart={chart} />;
  if (chart.type === "share") return <ShareChart chart={chart} />;
  if (chart.type === "line") return <LineChart chart={chart} />;
  if (chart.type === "corr") return <CorrChart chart={chart} />;
  return null;
}

function BarsChart({ chart }) {
  const max = Math.max(...chart.items.map((i) => Math.abs(i.value)), 1e-9);
  return (
    <div className="mchart-bars">
      {chart.items.map((item, i) => (
        <div key={`${item.label}-${i}`} className={`mchart-row ${item.highlight ? "is-highlight" : ""}`}>
          <span className="mchart-label" title={item.label}>{item.label}</span>
          <div className="mchart-track">
            <motion.div
              className="mchart-fill"
              initial={{ width: 0 }}
              whileInView={{ width: `${Math.max(2, (Math.abs(item.value) / max) * 100)}%` }}
              viewport={{ once: true }}
              transition={{ duration: 0.7, delay: i * 0.04, ease: [0.16, 1, 0.3, 1] }}
            />
          </div>
          <span className="mchart-value">{formatMetricValue(item.value, chart.format)}</span>
        </div>
      ))}
    </div>
  );
}

function ShareChart({ chart }) {
  return (
    <div className="mchart-share">
      <div className="mchart-strip">
        {chart.items.map((item, i) => (
          <motion.span
            key={`${item.label}-${i}`}
            className={`mchart-strip-seg ${item.highlight ? "is-highlight" : ""} ${item.muted ? "is-muted" : ""}`}
            initial={{ flexGrow: 0 }}
            whileInView={{ flexGrow: item.share }}
            viewport={{ once: true }}
            transition={{ duration: 0.8, delay: i * 0.05, ease: [0.16, 1, 0.3, 1] }}
            title={`${item.label}: ${formatMetricValue(item.share, "share")}`}
          />
        ))}
      </div>
      <BarsChart
        chart={{
          format: "share",
          items: chart.items.map((i) => ({ label: i.label, value: i.share, highlight: i.highlight })),
        }}
      />
    </div>
  );
}

function CorrChart({ chart }) {
  return (
    <div className="mchart-corr">
      {chart.items.map((item, i) => {
        const w = Math.min(Math.abs(item.value), 1) * 50;
        return (
          <div key={`${item.label}-${i}`} className={`mchart-row ${item.highlight ? "is-highlight" : ""}`}>
            <span className="mchart-label" title={item.label}>{item.label}</span>
            <div className="mchart-track is-diverging">
              <span className="mchart-zero" />
              <motion.div
                className={`mchart-fill ${item.value < 0 ? "is-negative" : ""}`}
                style={item.value < 0 ? { right: "50%" } : { left: "50%" }}
                initial={{ width: 0 }}
                whileInView={{ width: `${w}%` }}
                viewport={{ once: true }}
                transition={{ duration: 0.7, delay: i * 0.04 }}
              />
            </div>
            <span className="mchart-value">{item.value.toFixed(2)}</span>
          </div>
        );
      })}
    </div>
  );
}

const W = 560;
const H = 150;
const PAD = { top: 12, right: 10, bottom: 22, left: 10 };

function LineChart({ chart }) {
  const n = chart.labels.length;
  const all = chart.series.flatMap((s) => s.values).filter(Number.isFinite);
  if (!all.length || n < 2) return null;
  let lo = Math.min(...all);
  let hi = Math.max(...all);
  if (hi === lo) {
    hi += 1;
    lo -= 1;
  }
  const pad = (hi - lo) * 0.08;
  lo -= pad;
  hi += pad;

  const x = (i) => PAD.left + (i / (n - 1)) * (W - PAD.left - PAD.right);
  const y = (v) => PAD.top + (1 - (v - lo) / (hi - lo)) * (H - PAD.top - PAD.bottom);

  // Break lines at gaps instead of drawing through missing periods.
  const paths = (values) => {
    const segs = [];
    let current = "";
    values.forEach((v, i) => {
      if (!Number.isFinite(v)) {
        if (current) segs.push(current);
        current = "";
        return;
      }
      current += `${current ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
    });
    if (current) segs.push(current);
    return segs;
  };

  const tickIdx = [0, Math.floor((n - 1) / 2), n - 1];

  return (
    <div className="mchart-line">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={chart.caption}>
        <defs>
          <linearGradient id="mchart-area" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity="0.22" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>

        {chart.markAt !== undefined && (
          <>
            <rect
              x={x(chart.markAt)}
              y={PAD.top}
              width={W - PAD.right - x(chart.markAt)}
              height={H - PAD.top - PAD.bottom}
              className="mchart-after"
            />
            <line x1={x(chart.markAt)} x2={x(chart.markAt)} y1={PAD.top} y2={H - PAD.bottom} className="mchart-mark" />
          </>
        )}

        {chart.series
          .slice()
          .sort((a, b) => Number(a.highlight) - Number(b.highlight))
          .map((s) =>
            paths(s.values).map((d, k) => (
              <motion.path
                key={`${s.name}-${k}`}
                d={d}
                className={`mchart-path ${s.highlight ? "is-highlight" : ""}`}
                initial={{ pathLength: 0 }}
                whileInView={{ pathLength: 1 }}
                viewport={{ once: true }}
                transition={{ duration: 1.1, ease: "easeInOut" }}
              />
            ))
          )}

        {chart.markPoint !== undefined && Number.isFinite(chart.series[0].values[chart.markPoint]) && (
          <circle
            cx={x(chart.markPoint)}
            cy={y(chart.series[0].values[chart.markPoint])}
            r="5"
            className="mchart-point"
          />
        )}
      </svg>

      <div className="mchart-axis">
        {tickIdx.map((i) => (
          <span key={i}>{chart.labels[i]}</span>
        ))}
      </div>

      {chart.series.length > 1 && (
        <div className="mchart-legend">
          {chart.series.map((s) => (
            <span key={s.name} className={s.highlight ? "is-highlight" : ""}>
              <i />
              {s.name}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
