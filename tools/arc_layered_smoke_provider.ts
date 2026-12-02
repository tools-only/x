/** Offline scripted provider for the layered profile: emits python calls; every request it receives is recorded in
 * <ARC_RUN_ROOT>/smoke-requests.jsonl so that the run can show what the model was actually sent. */
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { scriptedProviderTransport } from "../tests/pi_scripted_provider_transport.ts";

const ACT = "a = [v for v in valid_actions if v not in ('RESET', 'MOUSE')] or [{'action': 'MOUSE', 'x': 10, 'y': 10}]\n" +
  "before = current_frame\nr = submit_actions(a[:2])\nprint(r['lines'], 'refreshed:', before is not current_frame)";
const SCRIPT: Array<{ text?: string; code?: string; consult?: boolean; tool?: string; args?: Record<string, unknown>; stop?: "length"; filler?: boolean; thinking?: string }> = [
  { code: "seg = current_frame.segmentation\nprint(len(seg['nodes']), valid_actions)" },
  { text: "World model: first guess\nPlan: try the first action", code: ACT },
  { text: "I will think about it." },
  { text: "World model: revised guess", code: ACT },
  { text: "cut off", stop: "length" },
  { text: "Cross-level notes: kept after the length stop", code: ACT },
  { text: "x".repeat(60000), code: "print('y' * 9000)" },
  { code: ACT },
  { code: ACT },
];
const L5_SCRIPT: typeof SCRIPT = [
  { tool: "read_component", args: { kind: "orchestration", name: "typescript_contract" } },
  { tool: "reflect_component", args: { op: "add", kind: "memory", name: "checkpoint", scope: "game", body: "L5_WIRE_CHECKPOINT" } },
  { tool: "reflect_component", args: { op: "add", kind: "orchestration", name: "policy", format: "loop-policy-ts-v1", scope: "game", body:
    'import type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration"; export function initialState(){return {n:0};} export function reduce(e:LoopEvent,s:{n:number},v:LoopView):PolicyResult{return {state:{n:s.n+1+(v.lastPass.resets??0)},policy:{use:{memory:["checkpoint"],tools:{nativeAllow:["python","read_component","reflect_component"],componentAllow:[]}},flow:{onSettle:"inherit",maxActionsPerPass:4},guards:{resetPolicy:"avoid_unless_dead",minUntriedBeforeReset:1}}};}' } },
  { code: "assert 'RESET' not in valid_actions\nmove = next(v for v in valid_actions if v != 'MOUSE')\nr = submit_actions(['RESET', move, 'RESET', 'RESET'])\nassert r['executed_count'] == 4 and 'RESET' not in r['valid_actions']" },
  { tool: "reflect_component", args: { op: "retire", kind: "memory", name: "checkpoint" } },
  { code: "print('L5_FALLBACK', current_frame.step)" },
  { text: "done" },
];
const READ_ACT_SCRIPT: typeof SCRIPT = [
  { code: "initial_step = current_frame.step\nobjects = current_frame.segmentation['nodes']\n" +
      "if objects:\n    detail = objects[0]['color']\nelse:\n    detail = len(current_frame.grid)\n" +
      "print('READ_PATH', initial_step, len(objects), detail)\n" +
      "if 'UP' in valid_actions:\n    r = submit_actions('UP')\n    print('POST_ACT', current_frame.step, len(history), r['executed_count'])" },
  { code: "print('NEXT_TURN', initial_step, current_frame.step, len(history))\nsubmit_actions('RIGHT')" },
];
const CYCLE_SCRIPT: typeof SCRIPT = [
  { code: "print('OBSERVATION_1', len(valid_actions))" },
  { code: "print('OBSERVATION_2', len(valid_actions))" },
  { code: "a = [v for v in valid_actions if v not in ('RESET', 'MOUSE')]\nif a: submit_actions(a[0])" },
  { text: "done" },
];
const REASONING_SCRIPT: typeof SCRIPT = Array.from({ length: 7 }, (_, index) => ({
  thinking: `${index}:` + "r".repeat(7000),
  code: "a = [v for v in valid_actions if v not in ('RESET', 'MOUSE')]\nif a: submit_actions(a[0])",
}));
const JOINT_ACTION = "a = [v for v in valid_actions if v not in ('RESET', 'MOUSE')]\n" +
  "if a: submit_actions(a[0])\n" +
  "print('JOINT_ACTION', current_frame.step)";
const JOINT_SCRIPT: typeof SCRIPT = [
  ...Array.from({ length: 4 }, (_, index) => ({
    thinking: `JOINT_ACTION_${index}:` + "r".repeat(7000),
    code: JOINT_ACTION,
  })),
  { text: "switch to observation-only probes now" },
  ...Array.from({ length: 4 }, (_, index) => ({
    thinking: `JOINT_OBSERVE_${index}:` + "o".repeat(7000),
    code: "print('JOINT_OBSERVE', " + index + ", len(valid_actions))",
  })),
  { code: "print('JOINT_AFTER_LIMIT', current_frame.step)\n" + JOINT_ACTION },
  {
    code: "@tool(scope='game')\n" +
      "def measure(args):\n" +
      "    return {'value': args['value'] + 1}\n" +
      "print('JOINT_TOOL_DEFINED')",
  },
  {
    code: "print('JOINT_PUBLISHED_RESULT', measure.measure({'value': 2}))\n" + JOINT_ACTION,
  },
  { text: "done" },
];
const PRIME_SCRIPT: typeof SCRIPT = [
  { code: "@tool(scope='game')\ndef measure(args):\n    return {'value': args['value'] + 1}\nprint('TOOL_DEFINED')" },
  { code: "print('TOOL_RESULT', measure.measure({'value': 2}))\na = [v for v in valid_actions if v not in ('RESET', 'MOUSE')]\nif a: submit_actions(a[0])" },
  { text: "done" },
];
const CONSULT_SCRIPT: typeof SCRIPT = [
  { consult: true },
  { text: "Parent received the consultation.", code: "submit_actions('UP')" },
  { text: "done" },
];
const EVO_WRITE_SCRIPT: typeof SCRIPT = [
  { code: "with open('work/claims/action_seen.py', 'w') as f: f.write('def check(t):\\n    return True if t.action == \\\"UP\\\" else None\\n')\nprint(submit_actions('UP')['lines'])" },
  { code: "print('CLAIM_AFTER_ACTION', harness_state['claims']['action_seen']['support'])\nsubmit_actions('UP')" },
];

export default function arcLayeredSmokeProvider(pi: ExtensionAPI) {
  let step = 0;
  const reasoningSmoke = ["reasoning", "joint"].includes(process.env.ARC_LAYERED_SMOKE_SCRIPT ?? "");
  pi.registerProvider(reasoningSmoke ? "az" : "offline-arc-layered-smoke", {
    api: "openai-completions", apiKey: "offline", baseUrl: "http://unused.invalid",
    models: [{ id: reasoningSmoke ? "qwen3.8-27b" : "scripted", name: "scripted", reasoning: reasoningSmoke, input: ["text", "image"], contextWindow: 175000, maxTokens: 16384,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple: scriptedProviderTransport((model, context) => {
      const stream = createAssistantMessageEventStream();
      const script = reasoningSmoke && process.env.ARC_LAYERED_SMOKE_SCRIPT === "joint" ? JOINT_SCRIPT
        : reasoningSmoke ? REASONING_SCRIPT
        : process.env.ARC_LAYERED_SMOKE_SCRIPT === "l5" ? L5_SCRIPT
        : process.env.ARC_LAYERED_SMOKE_SCRIPT === "cycle" ? CYCLE_SCRIPT
        : process.env.ARC_LAYERED_SMOKE_SCRIPT === "prime" ? PRIME_SCRIPT
        : process.env.ARC_LAYERED_SMOKE_SCRIPT === "evo-write" ? EVO_WRITE_SCRIPT
        : process.env.ARC_LAYERED_SMOKE_SCRIPT === "read-act" ? READ_ACT_SCRIPT
        : process.env.ARC_LAYERED_SMOKE_SCRIPT === "consult" ? CONSULT_SCRIPT : SCRIPT;
      const messages: any[] = context.messages ?? [], system = String(context.systemPrompt || getCurrentSystemPrompt(messages as any) || "");
      const child = system.startsWith("Give two mutually exclusive explanations");
      const row = script[step] ?? { text: "done" };
      if (!child) step += 1;
      const tools: any[] = (context.tools?.length ? context.tools : getCurrentTools(messages as any)) ?? [];
      const talk = messages.filter(message => message.role !== "system");
      const parts = (message: any) => typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
      const users = talk.filter(message => message.role === "user");
      appendFileSync(join(process.env.ARC_RUN_ROOT!, "smoke-requests.jsonl"), JSON.stringify({ step, child, tools: tools.map(tool => tool.name),
        system_start: system.slice(0, 80), system_chars: system.length, roles: talk.map(message => message.role),
        thinking_chars: talk.filter(message => message.role === "assistant").map(message => (message.content ?? []).filter((part: any) => part.type === "thinking").reduce((sum: number, part: any) => sum + part.thinking.length, 0)),
        images: talk.flatMap(parts).filter((part: any) => part.type === "image").length,
        calls: talk.filter(m => m.role === "assistant").flatMap(m => m.content.filter((p: any) => p.type === "toolCall").map((p: any) => p.id)),
        results: talk.filter(m => m.role === "toolResult").map(m => m.toolCallId),
        last_user: users.length ? parts(users.at(-1)).map((p: any) => p.type === "text" ? p.text : "[image]").join("\n") : null }) + "\n");
      const output: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [],
        stopReason: child ? "stop" : row.stop ?? (row.code || row.consult || row.tool ? "toolUse" : "stop"), timestamp: Date.now(),
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      stream.push({ type: "start", partial: output });
      if (child) output.content.push({ type: "text", text: "Two distinct explanations; probe with one action." });
      else if (row.text) output.content.push({ type: "text", text: row.text });
      if (!child && row.thinking) output.content.push({ type: "thinking", thinking: row.thinking, thinkingSignature: "reasoning_content" });
      if (!child && row.tool) output.content.push({ type: "toolCall", id: `call-${step}`, name: row.tool, arguments: row.args ?? {} });
      if (!child && row.code) output.content.push({ type: "toolCall", id: `call-${step}`, name: "python", arguments: { code: row.code } });
      if (!child && row.consult) output.content.push({ type: "toolCall", id: `call-${step}`, name: "consult", arguments: { name: "reframer", question: "What might explain the current frame?" } });
      stream.push({ type: "done", reason: output.stopReason as any, message: output });
      stream.end();
      return stream;
    }),
  });
}
