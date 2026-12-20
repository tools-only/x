import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ExtensionRunner } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js';
import { installPiHost } from '../packages/cognitive-harness/src/kernel/host_pi.ts';

function host(audit: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'task-request-evidence-'));
  const hooks = new Map<string, any[]>(), tools = new Map<string, any>();
  installPiHost({ registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand() {},
    on: (name: string, handler: any) => hooks.set(name, [...(hooks.get(name) ?? []), handler]) } as any, {
    root, experimentAudit: audit, experimentRunId: 'frozen-run',
    adapter: { domainId: 'request_evidence', describe: () => ({ taskPrompt: 'public task', nativeTools: [], unitName: 'unit', budgets: {} }) } as any,
    prime: [true, true, true, true], submission: { name: 'submit_candidate', detailsKey: 'candidate' },
    workspacePolicy: { workspaceRoot: root, enablePythonTool: false, enableWorkTool: false },
  } as any);
  // Installed Pi dispatcher, no model or network. The host hook does not need context getters.
  const runner = new ExtensionRunner([{ path: 'host', handlers: hooks }] as any, {} as any, root, {} as any, {} as any);
  const evidence = () => readFileSync(join(root, 'task-requests.jsonl'), 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
  return { root, hooks, tools, runner, evidence };
}

test('installed Pi dispatch captures public before-send payload without changing it', async () => {
  const h = host(true);
  const payload = { model: 'scripted', temperature: 0, stream: true, headers: { Authorization: 'credential' },
    messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'private-thought', signature: 'opaque' },
      { type: 'text', text: 'public answer' }, { type: 'tool_use', name: 'probe', input: { x: 4 } }],
      reasoning_content: 'private-reasoning', reasoning: 'also-private', signature: 'opaque', thoughtSignature: 'opaque' }],
    tools: [{ name: 'probe', input_schema: { type: 'object' } }] };
  const before = structuredClone(payload);
  assert.equal(h.runner.hasHandlers('before_provider_request'), true);
  assert.equal(await h.runner.emitBeforeProviderRequest(payload), payload);
  assert.deepEqual(payload, before);
  await h.runner.emitBeforeProviderRequest(payload);
  const rows = h.evidence();
  assert.deepEqual(rows.map(row => row.request_sequence), [1, 2]);
  assert.equal(rows[0].run_id, 'frozen-run');
  assert.equal(rows[0].process_instance, rows[1].process_instance);
  assert.match(rows[0].process_instance, /^[0-9a-f-]{36}$/);
  assert.match(rows[0].capture_scope, /not proof of proxy forwarding/);
  assert.deepEqual(rows[0].request.messages[0].content, before.messages[0].content.slice(1));
  assert.deepEqual(rows[0].request.tools, payload.tools);
  assert.doesNotMatch(JSON.stringify(rows), /private-|also-private|credential|opaque/);
  const restarted = host(true);
  await restarted.runner.emitBeforeProviderRequest(payload);
  assert.notEqual(rows[0].process_instance, restarted.evidence()[0].process_instance);
});

test('disabled request audit leaves dispatcher and tool surface unchanged', async () => {
  const disabled = host(false), enabled = host(true);
  assert.equal(disabled.hooks.has('before_provider_request'), false);
  assert.deepEqual([...disabled.tools.keys()], [...enabled.tools.keys()]);
  const payload = { model: 'scripted', messages: [] };
  assert.equal(await disabled.runner.emitBeforeProviderRequest(payload), payload);
  assert.equal(existsSync(join(disabled.root, 'task-requests.jsonl')), false);
});
