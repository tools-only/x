import type { Policy } from "../layered_orchestration_contract.ts";
import type { PolicyEvent } from "./policy_engine.ts";

export type KernelTool = { name: string; execute(args: any): Promise<unknown> };
export type ContextProjectRequest = { messages: unknown[]; systemPrompt?: string };
export type ContextProjectResult = ContextProjectRequest & { systemPrompt: string };
export type ToolCallEvent = { name: string; args: unknown; requestId?: string };
export type ToolInterceptResult = { block: true; reason: string };
export type ToolBatchEvent = { id: number; signals?: PolicyEvent["signals"] };
export interface HostPort {
  registerTools(tools: KernelTool[]): void;
  onContext(handler: (request: ContextProjectRequest) => ContextProjectResult | Promise<ContextProjectResult>): void;
  onBeforeTool(handler: (call: ToolCallEvent) => Promise<ToolInterceptResult | void>): void;
  onToolsCompleted(handler: (batch: ToolBatchEvent) => Promise<void>): void;
  onBeforeSettle(handler: (state: { id: number }) => Promise<Policy["flow"]["onSettle"]>): void;
  callModelForReview(options: { context: string; maxRounds: number }): Promise<unknown>;
}
