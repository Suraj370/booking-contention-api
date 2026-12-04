import { allAssertions, extraColumn, fmtInt, fmtMs } from './format.js';
import type { Report, StrategyRun, TestResult, Verdict } from './types.js';

// Pinned with Subresource Integrity: the browser refuses a modified file.
const CHART_JS_URL = 'https://cdn.jsdelivr.net/npm/chart.js@4.6.2/dist/chart.umd.min.js';
const CHART_JS_SRI = 'sha384-wFIO1nJgUOP2XDesMi2Xqyej8+jLnzOfBrJbdvz7Pp+UI88xOiL08fKFupi2KqR0';

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** JSON that is safe to embed inside a <script> element. */
const embedJson = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');

// Query operations grouped into three stack segments for the DB-load chart.
const OPERATION_GROUPS = [
  { name: 'Reads & locks (SELECT)', ops: ['select'] },
  { name: 'Transaction control', ops: ['begin', 'commit', 'rollback'] },
  { name: 'Writes', ops: ['update', 'insert', 'with', 'delete'] },
] as const;

function groupOperations(run: StrategyRun): number[] {
  const byOp = run.server.dbQueriesByOperation;
  const grouped = OPERATION_GROUPS.map((g) => g.ops.reduce((sum, op) => sum + (byOp[op] ?? 0), 0));
  // Anything unexpected still counts toward the total instead of vanishing.
  const known = new Set<string>(OPERATION_GROUPS.flatMap((g) => g.ops));
  const other = Object.entries(byOp).filter(([op]) => !known.has(op)).reduce((s, [, n]) => s + n, 0);
  grouped[0]! += other;
  return grouped;
}

function badge(label: string, verdict: Verdict, detail: string): string {
  const pass = verdict === 'PASS';
  return `
    <div class="badge ${pass ? 'badge--pass' : 'badge--fail'}" role="status">
      <span class="badge__icon" aria-hidden="true">${pass ? '✓' : '✕'}</span>
      <div>
        <div class="badge__label">${esc(label)}</div>
        <div class="badge__value">${pass ? 'PASS' : 'FAIL'} <span class="badge__detail">· ${esc(detail)}</span></div>
      </div>
    </div>`;
}

function testTable(test: TestResult): string {
  const extra = extraColumn(test);
  const rows = test.runs
    .map(
      (r) => `
      <tr>
        <th scope="row"><code>${esc(r.strategy)}</code></th>
        <td>${fmtInt(r.responses.success)}</td>
        <td>${fmtInt(r.responses.rejected)}</td>
        <td>${fmtInt(r.server.retries)}</td>
        <td>${fmtInt(r.server.dbQueries)}</td>
        <td>${esc(extra.value(r))}</td>
        <td>${fmtMs(r.latencyMs.p50)}</td>
        <td>${fmtMs(r.latencyMs.p95)}</td>
        <td>${fmtMs(r.latencyMs.p99)}</td>
        <td class="verdict verdict--${r.integrity === 'PASS' ? 'pass' : 'fail'}">
          <span aria-hidden="true">${r.integrity === 'PASS' ? '✓' : '✕'}</span> ${r.integrity}
        </td>
      </tr>`,
    )
    .join('');
  const checks = [...test.assertions, ...test.runs.flatMap((r) => r.assertions)]
    .map(
      (a) => `<li class="check check--${a.pass ? 'pass' : a.soft ? 'note' : 'fail'}">
        <span class="check__tag">${a.pass ? 'PASS' : a.soft ? 'NOTE' : 'FAIL'}</span>
        ${esc(a.label)} <span class="muted">(${esc(a.detail)})</span></li>`,
    )
    .join('');
  return `
    <section class="card">
      <p class="eyebrow">Test ${test.number}</p>
      <h2>${esc(test.title)}</h2>
      <p class="muted">${esc(test.description)}</p>
      <div class="table-scroll">
        <table>
          <thead><tr>
            <th scope="col">Strategy</th><th scope="col">Success</th><th scope="col">Rejected (409)</th>
            <th scope="col">Retries</th><th scope="col">DB queries</th><th scope="col">${esc(extra.header)}</th>
            <th scope="col">p50 (ms)</th><th scope="col">p95 (ms)</th><th scope="col">p99 (ms)</th><th scope="col">Integrity</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <details><summary>Assertions (${test.assertions.length + test.runs.reduce((n, r) => n + r.assertions.length, 0)})</summary>
        <ul class="checks">${checks}</ul>
      </details>
    </section>`;
}

export function renderHtml(report: Report): string {
  const [hotRow, singleSeat] = [report.tests[0]!, report.tests[1]!];
  const latencyRuns = [...hotRow.runs, ...singleSeat.runs];
  const checks = allAssertions(report);
  const count = (kind: string) => checks.filter((a) => a.kind === kind && !a.soft);
  const passed = (kind: string) => count(kind).filter((a) => a.pass).length;

  const chartData = {
    hotRow: {
      labels: hotRow.runs.map((r) => r.name),
      retries: hotRow.runs.map((r) => r.server.retries),
      dbQueries: hotRow.runs.map((r) => r.server.dbQueries),
    },
    latency: {
      labels: latencyRuns.map((r) => [r.test === 'hot-row' ? 'Hot row' : 'Single seat', r.name]),
      p50: latencyRuns.map((r) => +r.latencyMs.p50.toFixed(1)),
      p95: latencyRuns.map((r) => +r.latencyMs.p95.toFixed(1)),
      p99: latencyRuns.map((r) => +r.latencyMs.p99.toFixed(1)),
    },
    dbLoad: {
      labels: singleSeat.runs.map((r) => r.name),
      groups: OPERATION_GROUPS.map((g, i) => ({ name: g.name, data: singleSeat.runs.map((r) => groupOperations(r)[i]!) })),
      requests: singleSeat.runs[0]?.requests ?? 0,
    },
  };

  const env = report.environment;
  const commit = env.git.commit ? `${env.git.commit.slice(0, 7)}${env.git.dirty ? ' (dirty)' : ''}` : 'unknown';
  const notes = report.integrity.notes.map((n) => `<p class="note"><strong>Note</strong> ${esc(n)}</p>`).join('');
  const failures = report.integrity.failures.map((f) => `<li>${esc(f)}</li>`).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Booking contention benchmark · ${esc(report.runId)}</title>
<style>
  :root {
    color-scheme: dark;
    --page: #0b0b0b; --surface: #191919; --ink: #efefef; --ink-2: #9c9c9c;
    --grid: #303030; --axis: #474747; --hairline: rgba(255,255,255,0.10);
    --series-1: #338ced; --series-2: #e76624; --series-3: #00a888;
    --ord-1: #1757ac; --ord-2: #338ced; --ord-3: #84b9f3;
    --good: #0aac23; --critical: #dc3c3d; --warning: #fbb315;
    font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--page); color: var(--ink); line-height: 1.5; }
  main { max-width: 1200px; margin: 0 auto; padding: 32px 24px 64px; }
  h1 { font-size: 28px; margin: 0 0 4px; letter-spacing: -0.01em; }
  h2 { font-size: 18px; margin: 0 0 4px; }
  p { margin: 0; }
  .muted { color: var(--ink-2); }
  .eyebrow { color: var(--ink-2); font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; margin-bottom: 4px; }
  .meta { color: var(--ink-2); font-size: 14px; }
  .meta code, td code, th code { font-size: 13px; }
  code { font-family: ui-monospace, "Cascadia Code", Consolas, monospace; }

  .badges { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; margin: 24px 0 12px; }
  .badge { display: flex; gap: 12px; align-items: center; background: var(--surface); border: 1px solid var(--hairline);
           border-left: 4px solid var(--status); border-radius: 8px; padding: 14px 16px; }
  .badge--pass { --status: var(--good); }
  .badge--fail { --status: var(--critical); }
  .badge__icon { width: 28px; height: 28px; border-radius: 50%; display: grid; place-items: center; flex: none;
                 background: var(--status); color: #ffffff; font-weight: 700; }
  .badge__label { font-size: 13px; color: var(--ink-2); }
  .badge__value { font-size: 18px; font-weight: 600; }
  .badge__detail { font-size: 13px; font-weight: 400; color: var(--ink-2); }
  .note { background: var(--surface); border: 1px solid var(--hairline); border-left: 4px solid var(--warning);
          border-radius: 8px; padding: 10px 16px; margin-top: 12px; color: var(--ink); font-size: 14px; }
  .failures { background: var(--surface); border: 1px solid var(--critical); border-radius: 8px; padding: 12px 16px 12px 36px; margin-top: 12px; }

  .charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(440px, 1fr)); gap: 16px; margin-top: 24px; }
  .card { background: var(--surface); border: 1px solid var(--hairline); border-radius: 12px; padding: 20px; }
  .card--wide { grid-column: 1 / -1; }
  .chart-wrap { position: relative; height: 320px; margin-top: 16px; }
  .fallback { color: var(--ink-2); font-size: 14px; padding-top: 120px; text-align: center; }

  .tables { display: grid; gap: 16px; margin-top: 16px; }
  .table-scroll { overflow-x: auto; margin-top: 16px; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; font-variant-numeric: tabular-nums; }
  th, td { padding: 8px 12px; text-align: right; border-bottom: 1px solid var(--grid); white-space: nowrap; }
  thead th { color: var(--ink-2); font-weight: 500; border-bottom-color: var(--axis); }
  th[scope="row"], thead th:first-child { text-align: left; font-weight: 400; }
  .verdict { text-align: center; font-weight: 600; }
  .verdict--pass span { color: var(--good); }
  .verdict--fail span { color: var(--critical); }
  details { margin-top: 12px; }
  summary { cursor: pointer; color: var(--ink-2); font-size: 14px; }
  .checks { list-style: none; padding: 0; margin: 8px 0 0; font-size: 13px; }
  .check { padding: 4px 0; }
  .check__tag { display: inline-block; min-width: 44px; font-weight: 600; font-size: 12px; }
  .check--pass .check__tag { color: var(--good); }
  .check--fail .check__tag { color: var(--critical); }
  .check--note .check__tag { color: var(--warning); }
  pre { background: var(--page); border: 1px solid var(--hairline); border-radius: 8px; padding: 12px; overflow-x: auto; font-size: 12px; }
</style>
</head>
<body>
<main>
  <header>
    <p class="eyebrow">booking-contention-api</p>
    <h1>Booking contention benchmark</h1>
    <p class="meta">
      Run <code>${esc(report.runId)}</code> · ${esc(new Date(report.generatedAt).toLocaleString('en-US', { timeZone: 'UTC' }))} UTC ·
      Node.js ${esc(env.node)} · ${esc(env.postgresVersion.split(' ').slice(0, 2).join(' '))} ·
      ${env.cpus}× ${esc(env.cpuModel.trim())} · commit <code>${esc(commit)}</code>
    </p>
  </header>

  <section class="badges" aria-label="Integrity checks">
    ${badge('Zero double-bookings', report.integrity.zeroDoubleBookings, `${passed('double-booking')}/${count('double-booking').length} checks`)}
    ${badge('Zero deadlocks', report.integrity.zeroDeadlocks, `${passed('deadlock')}/${count('deadlock').length} checks`)}
    ${badge('All hard assertions', report.integrity.allHardAssertions, `${checks.filter((a) => !a.soft && a.pass).length}/${checks.filter((a) => !a.soft).length} passed`)}
  </section>
  ${notes}
  ${failures ? `<ul class="failures">${failures}</ul>` : ''}

  <section class="charts">
    <article class="card">
      <p class="eyebrow">Test 1 · Hot row</p>
      <h2>Retries and DB queries</h2>
      <p class="muted">200 concurrent bookings for 50 GA seats. Optimistic burns retries and queries; pessimistic queues and does neither.</p>
      <div class="chart-wrap"><canvas id="chart-hot-row" role="img"
        aria-label="Grouped bar chart of retries and DB queries for optimistic and pessimistic hot-row bookings"></canvas></div>
    </article>
    <article class="card">
      <p class="eyebrow">Test 2 · Single seat</p>
      <h2>DB load reduction</h2>
      <p class="muted">${chartData.dbLoad.requests} concurrent requests for seat A1. Optimistic and NOWAIT check idempotency in
        PostgreSQL first; the Redis gate answers idempotency and seat holds from Redis, so only the winner reaches PostgreSQL.</p>
      <div class="chart-wrap"><canvas id="chart-db-load" role="img"
        aria-label="Stacked bar chart of total DB queries per seat strategy, split by query type"></canvas></div>
    </article>
    <article class="card card--wide">
      <p class="eyebrow">Tests 1 &amp; 2 · Latency</p>
      <h2>Latency percentiles (client-side)</h2>
      <p class="muted">p50, p95 and p99 per strategy, in milliseconds, including lock waits and retries.</p>
      <div class="chart-wrap"><canvas id="chart-latency" role="img"
        aria-label="Grouped bar chart of p50, p95 and p99 latency for each strategy"></canvas></div>
    </article>
  </section>

  <section class="tables">
    ${report.tests.map(testTable).join('')}
    <section class="card">
      <p class="eyebrow">Reproducibility</p>
      <h2>Environment and configuration</h2>
      <details><summary>Server config (src/tuning.ts)</summary><pre>${esc(JSON.stringify(report.serverConfig, null, 2))}</pre></details>
      <details><summary>Load generator config</summary><pre>${esc(JSON.stringify(report.clientConfig, null, 2))}</pre></details>
      <details><summary>Environment</summary><pre>${esc(JSON.stringify(report.environment, null, 2))}</pre></details>
    </section>
  </section>
</main>

<script id="chart-data" type="application/json">${embedJson(chartData)}</script>
<script src="${CHART_JS_URL}" integrity="${CHART_JS_SRI}" crossorigin="anonymous"></script>
<script>
(() => {
  if (!window.Chart) {
    document.querySelectorAll('.chart-wrap').forEach((el) => {
      el.innerHTML = '<p class="fallback">Charts need cdn.jsdelivr.net. All numbers are in the tables below.</p>';
    });
    return;
  }
  const data = JSON.parse(document.getElementById('chart-data').textContent);
  const css = getComputedStyle(document.documentElement);
  const v = (name) => css.getPropertyValue(name).trim();
  const fmt = (n) => Number(n).toLocaleString('en-US');

  Chart.defaults.color = v('--ink-2');
  Chart.defaults.borderColor = v('--grid');
  Chart.defaults.font.family = 'system-ui, -apple-system, "Segoe UI", sans-serif';

  // One number at the end of a bar (mode "each") or atop a stack (mode "total").
  const endLabels = {
    id: 'endLabels',
    afterDatasetsDraw(chart, _args, opts) {
      if (!opts || !opts.mode) return;
      const { ctx } = chart;
      ctx.save();
      ctx.fillStyle = v('--ink');
      ctx.font = '600 12px ' + Chart.defaults.font.family;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      const visible = chart.data.datasets.map((_, i) => i).filter((i) => chart.isDatasetVisible(i));
      if (opts.mode === 'each') {
        for (const i of visible) {
          chart.getDatasetMeta(i).data.forEach((bar, j) => ctx.fillText(fmt(chart.data.datasets[i].data[j]), bar.x, bar.y - 4));
        }
      } else {
        chart.data.labels.forEach((_, j) => {
          const total = visible.reduce((s, i) => s + chart.data.datasets[i].data[j], 0);
          const top = Math.min(...visible.map((i) => chart.getDatasetMeta(i).data[j].y));
          const x = chart.getDatasetMeta(visible[0]).data[j].x;
          ctx.fillText(fmt(total), x, top - 4);
        });
      }
      ctx.restore();
    },
  };

  const base = (yTitle, extra = {}) => ({
    responsive: true,
    maintainAspectRatio: false,
    layout: { padding: { top: 20 } },
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { position: 'top', align: 'start', labels: { usePointStyle: true, pointStyle: 'rectRounded', boxWidth: 10, color: v('--ink-2') } },
      tooltip: {
        backgroundColor: v('--page'), borderColor: v('--hairline'), borderWidth: 1, padding: 10,
        titleColor: v('--ink'), bodyColor: v('--ink'),
        callbacks: { label: (c) => ' ' + c.dataset.label + ': ' + fmt(c.parsed.y) + (yTitle === 'ms' ? ' ms' : '') },
      },
      ...extra,
    },
    scales: {
      x: { grid: { display: false }, border: { color: v('--axis') }, ticks: { color: v('--ink-2') } },
      y: {
        beginAtZero: true,
        grid: { color: v('--grid') },
        border: { display: false },
        ticks: { color: v('--ink-2'), callback: (n) => fmt(n) },
        title: { display: true, text: yTitle, color: v('--ink-2') },
      },
    },
  });

  // Marks: 2px surface-colored gap, 4px rounded data end, anchored to the baseline.
  const bar = (label, values, color, rounded = true) => ({
    label, data: values, backgroundColor: color,
    borderColor: v('--surface'), borderWidth: 2, borderSkipped: 'start',
    borderRadius: rounded ? 4 : 0, maxBarThickness: 56,
  });

  new Chart(document.getElementById('chart-hot-row'), {
    type: 'bar',
    data: {
      labels: data.hotRow.labels,
      datasets: [bar('Retries', data.hotRow.retries, v('--series-1')), bar('DB queries', data.hotRow.dbQueries, v('--series-2'))],
    },
    options: base('count', { endLabels: { mode: 'each' } }),
    plugins: [endLabels],
  });

  const stackColors = [v('--series-1'), v('--series-2'), v('--series-3')];
  const groups = data.dbLoad.groups;
  const dbLoad = base('queries', { endLabels: { mode: 'total' } });
  dbLoad.scales.x.stacked = true;
  dbLoad.scales.y.stacked = true;
  new Chart(document.getElementById('chart-db-load'), {
    type: 'bar',
    data: {
      labels: data.dbLoad.labels,
      datasets: groups.map((g, i) => bar(g.name, g.data, stackColors[i], i === groups.length - 1)),
    },
    options: dbLoad,
    plugins: [endLabels],
  });

  new Chart(document.getElementById('chart-latency'), {
    type: 'bar',
    data: {
      labels: data.latency.labels,
      datasets: [
        bar('p50', data.latency.p50, v('--ord-1')),
        bar('p95', data.latency.p95, v('--ord-2')),
        bar('p99', data.latency.p99, v('--ord-3')),
      ],
    },
    options: base('ms'),
  });
})();
</script>
</body>
</html>
`;
}
