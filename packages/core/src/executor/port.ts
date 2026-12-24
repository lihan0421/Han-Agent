export interface ExecRequest {
  command: string;
  cwd: string;
  timeoutMs: number;
  allowNetwork?: boolean;
  workspaceRoot?: string;
}

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  executor: ExecutorName;
}

export type ExecutorName = "local" | "seatbelt" | "bwrap";

export interface Executor {
  readonly name: ExecutorName;
  isAvailable(): Promise<boolean>;
  run(req: ExecRequest, signal?: AbortSignal): Promise<ExecResult>;
}
