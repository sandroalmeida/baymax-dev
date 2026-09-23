export type WebSocketConnectionStatus =
  'connecting' | 'connected' | 'disconnected' | 'reconnecting' | 'error';

export interface TerminalFrame<T = unknown> {
  type: string;
  timestamp: string;
  processId?: string;
  taskId?: string;
  chunk?: string;
  data?: T;
}

export interface ActiveProcessSummary {
  id: string;
  pid?: number;
  command: string;
  args: string[];
  startedAt: string;
}

export interface TerminalConnectedPayload {
  clientId: string;
  activeProcesses: ActiveProcessSummary[];
}

export interface TerminalStageCompletePayload {
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
}

export interface TerminalErrorPayload {
  message: string;
  code?: string;
}

export type TerminalClientAction = 'subscribe' | 'unsubscribe' | 'ping';

export interface TerminalClientMessage {
  action?: TerminalClientAction;
  type?: string;
  processId?: string;
  taskId?: string;
  data?: unknown;
}
