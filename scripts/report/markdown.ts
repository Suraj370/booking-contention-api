import { extraColumn, fmtInt, fmtMs } from './format.js';
import type { Report, TestResult } from './types.js';

const cell = (s: string) => s.replace(/\|/g, '\|');

function testTable(test: TestResult): string {
  const extra = extraColumn(test);
  const head = ['Strategy', 'Success', 'Rejected (409)', 'Retries', 'DB queries', extra.header, 'p50 (ms)', 'p95 (ms)', 'p99 (ms)', 'Integrity'];
  const align = ['---', ...head.slice(1, -1).map(() => '--:'), ':-:'];
  const rows = test.runs.map((r) =>
    [
      `\`${r.strategy}\``,
      fmtInt(r.responses.success),
      fmtInt(r.responses.rejected),
      fmtInt(r.server.retries),
      fmtInt(r.server.dbQueries),
      extra.value(r),
      fmtMs(r.latencyMs.p50),
      fmtMs(r.latencyMs.p95),
      fmtMs(r.latencyMs.p99),
      r.integrity === 'PASS' ? '✅ PASS' : '❌ FAIL',
    ].map(cell),
  );
  return [head, align, ...rows].map((r) => `| ${r.join(' | ')} |`).join('\n');
}

export function renderMarkdown(report: Report): string {
  const { environment: env, integrity } = report;
  const badge = (v: string) => (v === 'PASS' ? '✅ PASS' : '❌ FAIL');
  const commit = env.git.commit ? `\`${env.git.commit.slice(0, 7)}\`${env.git.dirty ? ' (uncommitted changes)' : ''}` : 'unknown';
  const out: string[] = [
    '## Benchmark results',
    '',
    `Run \`${report.runId}\` on ${report.generatedAt.slice(0, 16).replace('T', ' ')} UTC · Node.js ${env.node} · ${env.postgresVersion.split(' ').slice(0, 2).join(' ')} · ` +
      `${env.cpus}× ${env.cpuModel.trim()} · commit ${commit}`,
    '',
    '| Integrity | Result |',
    '| --- | :-: |',
    `| Zero double-bookings | ${badge(integrity.zeroDoubleBookings)} |`,
    `| Zero deadlocks | ${badge(integrity.zeroDeadlocks)} |`,
    `| All hard assertions | ${badge(integrity.allHardAssertions)} |`,
  ];
  for (const test of report.tests) {
    out.push('', `### Test ${test.number}: ${test.title}`, '', test.description, '', testTable(test));
  }
  if (integrity.notes.length > 0) {
    out.push('', ...integrity.notes.map((n) => `> **Note:** ${n}`));
  }
  if (integrity.failures.length > 0) {
    out.push('', '**Failures**', '', ...integrity.failures.map((f) => `- ${f}`));
  }
  out.push(
    '',
    'Latency is client-side, per request. DB queries are the increase in `db_queries_total` for the strategy during the run, ' +
      'including `BEGIN`/`COMMIT`/`ROLLBACK`. Every strategy except `redis-gate` starts with an idempotency lookup in PostgreSQL; ' +
      '`redis-gate` checks idempotency and seat holds in Redis first, so rejected requests never reach PostgreSQL.',
    '',
  );
  return out.join('\n');
}
