import assert from 'node:assert/strict';
import test from 'node:test';
import { defineAgent, defineHandler, defineModel, definePrompt } from '@standardagents/spec';
import { accept, bindEngine, drain, initialize } from '../src/engine.mjs';
import { createState } from '../src/state.mjs';

async function context(doc, definitions, snapshots) {
  const ctx = { doc, agent: definitions.agents.main,
    registry: { async get(kind, key) { return definitions[kind]?.[key]; } },
    host: {}, save() { snapshots.push(JSON.stringify(doc)); } };
  bindEngine(ctx);
  ctx.state = await createState(ctx);
  return ctx;
}

function newDocument() {
  return { id: 'thread', agentId: 'main', packageId: 'test', ownerId: 'user',
    arguments: {}, messages: [], queue: [], side: 'a' };
}

test('recovery settles a lost execution, retains claimed history, and delivers pending handler work once', async () => {
  const snapshots = [], delivered = [];
  const definitions = {
    agents: { main: defineAgent({ name: 'main', sideA: { handler: 'record' }, sideB: { human: true } }) },
    handlers: { record: defineHandler({ execute: async (state, message) => {
      delivered.push([message.content, state.execution.stepCount, state.execution.currentSide]);
    } }) },
  };
  const original = await context(newDocument(), definitions, snapshots);
  await initialize(original);
  await original.state.injectMessage({ role: 'user', content: 'already claimed' });
  original.doc.status = { state: 'running', reason: null, since: 1 };
  const queued = await accept(original, { role: 'user', content: 'still pending' });
  const recovered = await context(JSON.parse(snapshots.at(-1)), definitions, snapshots);
  const statuses = [];
  recovered.emit = frame => { if (frame.type === 'thread_status') statuses.push([frame.status.state, frame.status.reason]); };
  await drain(recovered);
  await drain(recovered);
  assert.deepEqual(statuses, [['failed','execution_lost'], ['running',null], ['idle','handler_idle']]);
  assert.deepEqual(delivered, [['still pending', 0, 'a']]);
  assert.equal(recovered.doc.messages.at(-1).id, queued.messageId);
  assert.deepEqual(recovered.doc.messages.map(m => m.content), ['already claimed', 'still pending']);
});

test('cancellation from another RPC reaches the active provider and preserves the inbound message', async () => {
  const started = Promise.withResolvers();
  const definitions = {
    agents: { main: defineAgent({ name: 'main', sideA: { prompt: 'root_prompt' }, sideB: { human: true } }) },
    prompts: { root_prompt: definePrompt({ name: 'root_prompt', model: 'model', toolDescription: 'Reply', prompt: 'Reply' }) },
    models: { model: defineModel({ name: 'model', model: 'test-model', provider: () => ({
      generate: async ({ signal }) => {
        started.resolve();
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        return { content: 'late answer', finishReason: 'stop' };
      },
    }) }) },
  };
  const ctx = await context(newDocument(), definitions, []);
  await initialize(ctx);
  await accept(ctx, { role: 'user', content: 'hello' });
  const running = drain(ctx);
  await started.promise;
  const endpoint = await context(ctx.doc, definitions, []);
  assert.equal(endpoint.state.execution, null);
  await drain(endpoint);
  endpoint.abort('aborted_by_user');
  await running;
  assert.equal(ctx.doc.status.reason, 'aborted_by_user');
  assert.deepEqual(ctx.doc.messages.map(m => m.content), ['hello']);
});

test('a direct subprompt invocation from an endpoint gets an execution and returns its tool result', async () => {
  const definitions = {
    agents: { main: defineAgent({ name: 'main', sideA: { prompt: 'root' }, sideB: { human: true } }) },
    prompts: Object.fromEntries(['root', 'nested'].map(name =>
      [name, definePrompt({ name, model: 'local', toolDescription: name, prompt: name })])),
    models: { local: defineModel({ name: 'local', model: 'local', provider: (_config, { state }) => ({
      async generate() {
        assert.deepEqual(state.execution.promptPath, ['root', 'nested']);
        return { content: 'nested reply', finishReason: 'stop' };
      },
    }) }) },
  };
  const ctx = await context(newDocument(), definitions, []);
  await initialize(ctx);
  assert.deepEqual(await ctx.state.invokeTool('nested', {}), { status: 'success', result: 'nested reply' });
  assert.equal(ctx.doc.messages.length, 1);
  assert.equal(ctx.doc.messages[0].depth, 1);
  assert.equal(ctx.state.execution, null);
});
