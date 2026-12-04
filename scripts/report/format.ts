import type { Assertion, Report, StrategyRun, TestResult } from './types.js';

export const fmtMs = (ms: number): string => (Number.isFinite(ms) ? ms.toFixed(1) : '-');
export const fmtInt = (n: number): string => n.toLocaleString('en-US');

/** Run passes only if its own hard assertions and its test's shared ones all pass. */
export function hardFailures(assertions: Assertion[]): Assertion[] {
  return assertions.filter((a) => !a.pass && !a.soft);
}

export function allAssertions(report: Report): Array<Assertion & { where: string }> {
  return report.tests.flatMap((t) => [
    ...t.assertions.map((a) => ({ ...a, where: `Test ${t.number}` })),
    ...t.runs.flatMap((r) => r.assertions.map((a) => ({ ...a, where: `Test ${t.number}` }))),
  ]);
}

/** Context column that differs per test, for the Markdown and HTML tables. */
export function extraColumn(test: TestResult): { header: string; value: (r: StrategyRun) => string } {
  switch (test.id) {
    case 'hot-row':
      return { header: 'Seats sold', value: (r) => `${String(r.database.bookings)}/${String(r.database.capacity)}` };
    case 'single-seat':
      return { header: 'DB queries/request', value: (r) => (r.server.dbQueries / r.requests).toFixed(2) };
    case 'overlap':
      return { header: '5xx', value: (r) => String(r.responses.other) };
  }
}
