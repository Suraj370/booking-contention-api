import Table from 'cli-table3';
import { fmtInt, fmtMs } from './format.js';
import type { Report, TestResult } from './types.js';

// ANSI styling only on a terminal (and not when NO_COLOR is set), so logs and CI output stay clean.
export const useColor = process.stdout.isTTY === true && process.env.NO_COLOR === undefined;
const style = (code: number) => (text: string) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);
export const bold = style(1);
export const green = style(32);
export const yellow = style(33);
export const red = style(31);
export const dim = style(2);

// compact: no rule between body rows (the header rule stays); with 2-3 rows they are just noise.
const tableStyle = { head: useColor ? ['cyan'] : [], border: useColor ? ['gray'] : [], compact: true };

/** Side-by-side comparison of every strategy in one test. */
export function printTestTable(test: TestResult): void {
  const table = new Table({
    head: ['Strategy', 'Success', 'Rejected (409)', 'Retries', 'Total DB Queries', 'p50 (ms)', 'p95 (ms)', 'p99 (ms)', 'Integrity Check'],
    colAligns: ['left', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'center'],
    style: tableStyle,
  });
  for (const r of test.runs) {
    table.push([
      r.strategy,
      fmtInt(r.responses.success),
      fmtInt(r.responses.rejected),
      fmtInt(r.server.retries),
      fmtInt(r.server.dbQueries),
      fmtMs(r.latencyMs.p50),
      fmtMs(r.latencyMs.p95),
      fmtMs(r.latencyMs.p99),
      r.integrity === 'PASS' ? green('PASS') : red('FAIL'),
    ]);
  }
  console.log(table.toString());
}

export function printSummary(report: Report): void {
  const verdict = (v: string) => (v === 'PASS' ? green('PASS') : red('FAIL'));
  const table = new Table({
    head: ['Integrity', 'Result'],
    colAligns: ['left', 'center'],
    style: tableStyle,
  });
  table.push(
    ['Zero double-bookings', verdict(report.integrity.zeroDoubleBookings)],
    ['Zero deadlocks', verdict(report.integrity.zeroDeadlocks)],
    ['All hard assertions', verdict(report.integrity.allHardAssertions)],
  );
  console.log(table.toString());
  for (const n of report.integrity.notes) console.log(`  ${yellow('NOTE')}  ${n}`);
  for (const f of report.integrity.failures) console.log(`  ${red('FAIL')}  ${f}`);
}
