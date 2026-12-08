import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { createState, callRemoteState, relationships, runSubagentTool, finishChild, nextEffectAt, runDueEffects } from '../src/state.mjs';

async function context(options = {}) {
  const doc = { id: 't', agentId: 'main', packageId: 'p', ownerId: 'u', arguments: {}, messages: [], queue: [], side: 'a' };
  const ctx = { doc, registry: { get: async () => undefined }, save() {}, ...options };
  ctx.state = await createState(ctx);
  return ctx;
}

test('JSON checkpoints isolate callers and restart a thread with fresh scratch state', async () => {
  let saved;
  const ctx = await context();
  ctx.save = () => { saved = JSON.stringify(ctx.doc); };
  ctx.state.context.scratch = 1;
  const source = { list: ['A', false] };
  const writing = ctx.state.setValue('__proto__', source);
  assert.ok(saved, 'checkpoint completed before yielding');
  await writing;
  source.list.length = 0;
  (await ctx.state.getValue('__proto__')).list.push('edited copy');
  const restored = (await context({ doc: JSON.parse(saved) })).state;
  assert.deepEqual(await restored.getValue('__proto__'), { list: ['A', false] });
  assert.deepEqual(restored.context, {});
  assert.equal(await restored.getValue('constructor'), null);
  assert.equal(await (await context()).state.getValue('__proto__'), null);
  await restored.setValue('__proto__', undefined);
  assert.equal(await restored.getValue('__proto__'), null);

  ctx.save = () => { throw new Error('storage full'); };
  await assert.rejects(ctx.state.setValue('partial', 42), /storage full/);
  assert.equal(await ctx.state.getValue('partial'), null);
});

test('message lifecycle hooks can transform input, reject insertion, and fail after committing', async () => {
  const ctx = await context();
  const events = [];
  ctx.runHook = async (position, ...args) => {
    events.push(position);
    if (position === 'before_create_message') {
      if (args[0].content === 'blocked') throw new Error('blocked');
      return { ...args[0], silent: true };
    }
    if (position === 'after_create_message') {
      assert.ok(await ctx.state.getMessage(args[0].id));
      args[0].metadata.escaped = true;
      throw new Error('observer failed');
    }
    if (position === 'before_update_message') return { ...args[1], metadata: { edited: true } };
  };
  const m = await ctx.state.injectMessage({ role: 'user', content: 'ok', metadata: { start: 1 } });
  assert.equal(m.silent, true);
  await assert.rejects(ctx.state.injectMessage({ role: 'user', content: 'blocked' }), /blocked/);
  assert.equal((await ctx.state.getMessages()).total, 0);
  assert.equal((await ctx.state.getMessages({ includeSilent: true })).total, 1);
  assert.deepEqual((await ctx.state.updateMessage(m.id, { content: 'edit' })).metadata, { start: 1, edited: true });
  assert.deepEqual(events, ['before_create_message', 'after_create_message', 'before_create_message', 'before_update_message', 'after_update_message']);
});

test('pending effects survive restart, run once on concurrent alarms, and respect cancellation', async () => {
  const ran = [];
  const registry = { get: async () => ['record', z.object({ value: z.string() }), async (state, args) => {
    ran.push([state.threadId, state.execution, args.value]);
    await state.setValue('result', args.value);
  }] };
  const ctx = await context({ registry });
  const args = { value: 'first' };
  await ctx.state.scheduleEffect('record', args);
  args.value = 'changed';
  const canceled = await ctx.state.scheduleEffect('record', args, 60000);
  const restored = await context({ doc: structuredClone(ctx.doc), registry });
  assert.ok(nextEffectAt(restored) <= Date.now());
  assert.equal(await restored.state.removeScheduledEffect(canceled), true);
  await Promise.all([runDueEffects(restored), runDueEffects(restored)]);
  assert.deepEqual(ran, [['t', null, 'first']]);
  assert.equal(await restored.state.getValue('result'), 'first');
  assert.equal(nextEffectAt(restored), null);
});

test('a side-B blocking relationship copies files, propagates env, and continues its existing child', async () => {
  const childAgent = { name: 'kid', sideA: { prompt: 'kid_prompt' }, sideB: { human: true } };
  const parentAgent = { sideA: { human: true }, sideB: { handler: 'parent', subagents: [
    { as: 'worker', agent: 'kid', blocking: true, maxInstances: 1, initUserMessageProperty: 'task',
      initAttachmentsProperty: 'paths', scopedEnv: ['LOCAL'] },
  ] } };
  const registry = { async get(kind, name) {
    if (kind === 'agents' && name === 'kid') return childAgent;
    if (kind === 'prompts' && name === 'kid_prompt') return {
      requiredSchema: z.object({ task: z.string(), paths: z.array(z.string()).optional() }),
      variables: [{ name: 'LOCAL', scoped: true, required: true }],
    };
  } };
  const threads = new Map();
  const host = {
    async createThread(options) {
      const child = await context({ doc: { ...options, id: options.threadId, messages: [], queue: [], side: 'a' },
        agent: childAgent, host, registry });
      child.runHook = (position, message) => {
        if (position === 'before_create_message') return { ...message, metadata: {} };
      };
      threads.set(child.doc.id, child);
      return { id: child.doc.id };
    },
    callThread(id, method, args) { return callRemoteState(threads.get(id), method, args); },
    async sendMessage(id, input) {
      const target = threads.get(id);
      await target.state.injectMessage(input);
      if (target.agent === childAgent) await finishChild(target, { result: input.content, status: 'idle' });
    },
  };
  const parent = await context({ host, registry, agent: parentAgent });
  parent.doc.side = 'b';
  threads.set(parent.doc.id, parent);
  assert.deepEqual(await relationships(parent, 'a'), []);
  await parent.state.setValue('private', 'only parent');
  await parent.state.setEnv('LOCAL', 'one', { type: 'text' });
  await parent.state.writeFile('doc.txt', 'document', 'text/plain');
  const spawnObserved = [];
  parent.runHook = (position, input) => {
    if (position === 'after_subagent_created') spawnObserved.push(input.threadId);
  };
  const invoke = task => runSubagentTool(parent, 'subagent_create', {
    agent: 'worker', name: 'Research', arguments: { task, paths: ['/doc.txt'] },
  });
  assert.equal((await runSubagentTool(parent, 'subagent_create', { agent: 'worker', name: 'Incomplete' })).status, 'error');
  assert.equal(parent.state.children.length, 0);
  assert.deepEqual(await invoke('first'), { status: 'success', result: 'first' });
  assert.deepEqual(await invoke('second'), { status: 'success', result: 'second' });
  assert.equal(parent.state.children.length, 1);
  assert.deepEqual(spawnObserved, [parent.state.children[0].reference]);
  const child = await parent.state.getChildThread(parent.state.children[0].reference);
  assert.deepEqual(threads.get(child.threadId).doc.childSessions, {});
  const { messages } = await child.getMessages({ order: 'asc' });
  assert.deepEqual(messages.map(m => m.content), ['first', 'second']);
  assert.equal(messages[0].role, 'user');
  assert.equal(new TextDecoder().decode(await child.readFile(messages[0].attachments[0].path)), 'document');
  const stream = await child.readFileStream(messages[0].attachments[0].path);
  for await (const chunk of stream) assert.equal(new TextDecoder().decode(chunk.data), 'document');
  assert.equal((await child.getParentThread()).threadId, parent.doc.id);
  assert.equal(await child.getValue('private'), null);
  assert.equal(child.arguments.task, 'first');
  assert.equal(parent.doc.messages[0].role, 'assistant');
  assert.equal(parent.doc.messages[0].silent, true);
  await parent.state.setEnv('LOCAL', 'two');
  await parent.state.setEnv('SHARED', 'shared', { type: 'text' });
  assert.equal(await child.env('LOCAL'), 'one');
  assert.equal(await child.env('SHARED'), 'shared');
  await child.terminate();
  assert.equal(parent.state.children[0].status, 'terminated');
  await assert.rejects(child.queueMessage({ role: 'user', content: 'again' }), /terminated/i);
  await assert.rejects(callRemoteState(parent, 'constructor', []), /Unknown remote/);
});

test('envType honors thread classification and declarations from the active prompt and agent', async () => {
  const ctx = await context({
    agent: { sideA: { prompt: 'p' }, variables: [{ name: 'LABEL', type: 'text' }, { name: 'TOKEN', type: 'secret' }] },
    registry: { get: async () => ({ variables: [{ name: 'CITY', type: 'text' }, { name: 'TOKEN', type: 'text' }] }) },
  });
  assert.equal(await ctx.state.envType('LABEL'), 'text');
  assert.equal(await ctx.state.envType('CITY'), 'text');
  assert.equal(await ctx.state.envType('TOKEN'), 'secret');
  assert.equal(await ctx.state.envType('UNKNOWN'), 'secret');
  await ctx.state.setEnv('LABEL', 'private', { type: 'secret' });
  assert.equal(await ctx.state.envType('LABEL'), 'secret');
});
