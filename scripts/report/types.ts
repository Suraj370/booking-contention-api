/** Structured results of one bombard run: the single source for every report format. */

export type TestId = 'hot-row' | 'single-seat' | 'overlap';

/** What an assertion protects. Drives the HTML integrity badges. */
export type AssertionKind = 'double-booking' | 'deadlock' | 'correctness';

export type Verdict = 'PASS' | 'FAIL';

export interface Assertion {
  label: string;
  pass: boolean;
  detail: string;
  kind: AssertionKind;
  /** Documents an expected weakness (e.g. optimistic shortfall); never fails the run. */
  soft: boolean;
}

export interface LatencyStats {
  min: number;
  mean: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export interface StrategyRun {
  test: TestId;
  /** Metric label, e.g. "inventory/optimistic". */
  strategy: string;
  /** Human label, e.g. "Optimistic". */
  name: string;
  requests: number;
  wallMs: number;
  responses: {
    success: number; // 201
    rejected: number; // 409
    other: number; // anything else, incl. network errors
    byCode: Record<string, number>; // non-201 responses by error code
  };
  latencyMs: LatencyStats;
  /** Every request's client-side latency, in firing order. */
  samplesMs: number[];
  /** Increase in the server's Prometheus counters during this run. */
  server: {
    retries: number;
    dbQueries: number;
    dbQueriesByOperation: Record<string, number>;
  };
  /** Post-run state read directly from PostgreSQL. */
  database: Record<string, unknown>;
  assertions: Assertion[];
  integrity: Verdict;
}

export interface TestResult {
  id: TestId;
  number: 1 | 2 | 3;
  title: string;
  description: string;
  runs: StrategyRun[];
  /** Checks that span every run of the test (e.g. pg_stat_database deadlocks). */
  assertions: Assertion[];
}

export interface Report {
  schemaVersion: 1;
  runId: string;
  generatedAt: string;
  durationMs: number;
  environment: {
    node: string;
    platform: string;
    arch: string;
    cpus: number;
    cpuModel: string;
    totalMemoryGb: number;
    postgresVersion: string;
    git: { commit: string | null; dirty: boolean | null };
    target: { baseUrl: string; databaseUrl: string };
  };
  /** Server tunables from src/tuning.ts in this checkout. */
  serverConfig: Record<string, unknown>;
  /** Load generator settings. */
  clientConfig: Record<string, unknown>;
  tests: TestResult[];
  integrity: {
    zeroDoubleBookings: Verdict;
    zeroDeadlocks: Verdict;
    allHardAssertions: Verdict;
    failures: string[];
    notes: string[];
  };
}
