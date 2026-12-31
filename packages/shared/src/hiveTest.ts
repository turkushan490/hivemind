// R313: "Test HiveMind": the owner tests the whole app with a local AI (server/src/agent/hiveTest.ts, the page's tab).

/** open = "not finished": out of time, stopped, or something it needs is not there. That is never "wrong". */
export type HiveTestMark = 'right' | 'wrong' | 'open';

export interface HiveTestResult {
  id: string;
  title: string;
  mark: HiveTestMark;
  /** What is wrong, or why it is not finished (the exact error). */
  why?: string;
  /** Code could not decide this one: a local model that sees pictures did. */
  judgedBy?: string;
  /** The models that answered. */
  models: string[];
  ms: number;
  /** Data paths of the pictures of one that failed. */
  pictures?: string[];
  /** Of one that is not right: its steps and its answer, to look back at (its chat is gone). */
  trace?: string;
}

export interface HiveTestRun {
  id: string;
  version: string;
  startedAt: string;
  finishedAt?: string;
  /** How long it waited for real chats and other work. */
  waitedMs: number;
  night?: boolean;
  results: HiveTestResult[];
  /** Why it ended early. */
  ended?: string;
  /** At most 30 lines, made to paste. */
  report?: string;
}

export interface HiveTestState {
  /** The test user is there. */
  user: boolean;
  running: boolean;
  /** What it does now, in words. */
  phase: string;
  current?: HiveTestRun;
  /** Finished runs, newest first. */
  runs: HiveTestRun[];
  night: { on: boolean; time: string };
  questions: { id: string; title: string; ask: string; right: string }[];
}
