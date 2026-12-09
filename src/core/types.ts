/** Domain types. Pure: no SDK imports, no I/O. */

export type Role = "system" | "user" | "assistant" | "tool";

export interface Message {
  role: Role;
  content: string;
  toolName?: string;
}

export interface ModelInfo {
  provider: string;
  modelId: string;
  contextWindow: number;
  maxOutputTokens: number;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  /** Provider-reported or catalog-estimated cost for this request, in USD. */
  costUSD?: number;
}

export interface Task {
  id: string;
  prompt: string;
}

export interface ToolIntent {
  name: string;
  arguments: Record<string, unknown>;
}

export type Decision =
  | { kind: "respond"; content: string }
  | { kind: "call_tool"; intent: ToolIntent };

export interface Observation {
  name: string;
  ok: boolean;
  output: string;
  errorCode?: string;
}

export interface AgentState {
  task: Task;
  messages: Message[];
  observations: Observation[];
  iteration: number;
}