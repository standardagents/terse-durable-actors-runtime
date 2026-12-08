import { checkpoint, json } from './state-storage.mjs';
import { finishChild, persistMessage, updateChildStatus } from './state.mjs';
import { runHook } from './hooks.mjs';
import { decide, hookCall } from './provider.mjs';
import { executeEntry, lookupTool } from './engine-tools.mjs';
import { modelStep } from './model-step.mjs';

const active = new WeakMap();
const other = side => side === 'a' ? 'b' : 'a';
const sideFor = role => role === 'assistant' ? 'b' : 'a';
const roleFor = side => side === 'a' ? 'assistant' : 'user';
const backing = ctx => ctx.doc.side === 'a' ? ctx.agent.sideA : ctx.agent.sideB;
const failed = new Set(['step_error', 'fatal_error', 'execution_lost', 'session_fail']);
const limit = 256;

function transition(ctx, state, reason) {
  const prev = ctx.doc.status;
  if (prev?.state === state && prev.reason === reason) return;
  const status = { state, reason, since: Math.max(Date.now() * 1000, (prev?.since ?? 0) + 1) };
  checkpoint(ctx, { status });
  ctx.emit?.({ type: 'thread_status', status });
}

function enqueue(ctx, item) {
  if (ctx.doc.terminated) throw new Error('Thread terminated');
  checkpoint(ctx, { queue: [...ctx.doc.queue, json({ ...item, flowId: active.get(ctx.doc)?.execution?.flowId })] });
  ctx.wake?.();
}

function requireGrant(ctx, name) {
  const uses = ctx.callerTool?.uses;
  if (uses && !uses.includes(name)) throw new Error('Undeclared tool dependency ' + name);
}

export async function accept(ctx, input) {
  const value = typeof input === 'string' ? { content: input } : input;
  if (!value || typeof value !== 'object') throw new TypeError('Expected a message');
  const role = value.role ?? (ctx.agent.sideA.human ? 'assistant' : 'user');
  if (!['user', 'assistant', 'system'].includes(role)) throw new TypeError('Invalid inbound message role');
  const content = value.content ?? value.text ?? '';
  if (typeof content !== 'string' || value.attachments != null && !Array.isArray(value.attachments)) throw new TypeError('Invalid inbound message');
  for (const attachment of value.attachments ?? []) {
    if (typeof attachment === 'string' || attachment?.path) continue;
    if (!attachment?.name || !attachment.mimeType || typeof attachment.data !== 'string' ||
      attachment.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(attachment.data)) throw new TypeError('Invalid attachment');
  }
  const id = value.id ?? crypto.randomUUID();
  if (ctx.doc.messages.some(m => m.id === id) || ctx.doc.queue.some(q => q.input?.id === id)) throw new Error('Duplicate message id');
  enqueue(ctx, { kind: 'message', input: { id, role, content, attachments: value.attachments, silent: value.silent ?? false,
    metadata: value.metadata ?? {}, subagent_id: value.subagent_id } });
  return { messageId: id, status: 'queued' };
}

function claim(ctx) {
  active.set(ctx.doc, ctx);
  ctx.done = new Promise(resolve => { ctx.release = resolve; });
}

function release(ctx) {
  active.delete(ctx.doc);
  ctx.release();
  if (ctx.doc.queue.length) ctx.wake?.();
}

async function directTool(ctx, name, args) {
  const call = { id: crypto.randomUUID(), name, arguments: args };
  const execute = async () => invoke(ctx, await lookupTool(ctx, name, {}, true), call, false);
  if (ctx.execution) return execute();

  // Endpoints receive fresh contexts. A direct call still has to acquire the
  // same delivery slot as a queued turn, including when it runs a subprompt.
  while (active.has(ctx.doc)) await active.get(ctx.doc).done;
  if (ctx.doc.terminated) throw new Error('Thread terminated');
  claim(ctx);
  try {
    begin(ctx);
    await setSide(ctx, backing(ctx).human ? other(ctx.doc.side) : ctx.doc.side);
    const result = await execute();
    if (ctx.handoff) {
      const message = await changeAgent(ctx);
      enqueue(ctx, { kind: 'turn', side: ctx.doc.side, messageId: message?.id });
    }
    const terminal = ctx.terminal;
    if (terminal) await finishChild(ctx, { status: terminal.status ?? 'idle', result: terminal.result, notifyParent: terminal.notifyParent });
    transition(ctx, 'idle', terminal?.reason ?? ctx.abortReason ?? 'tool_completed');
    return result;
  } catch (error) {
    transition(ctx, 'failed', 'step_error');
    throw error;
  } finally {
    await Promise.allSettled(ctx.pendingMetadata ?? []);
    ctx.execution = ctx.prompt = ctx.frame = null;
    ctx.context = {};
    release(ctx);
  }
}

export function bindEngine(ctx) {
  ctx.runHook = (name, ...args) => runHook(ctx, name, ...args);
  ctx.decide = options => decide(ctx.state, options);
  ctx.queueMessage = input => accept(ctx, input);
  ctx.queueTool = (name, args) => {
    requireGrant(ctx, name);
    enqueue(ctx, { kind: 'tool', name, args, side: ctx.doc.side });
  };
  ctx.invokeTool = async (name, args) => {
    try {
      requireGrant(ctx, name);
      return await directTool(ctx, name, args);
    } catch (error) { return { status: 'error', error: String(error?.message ?? error) }; }
  };
  ctx.injectMessage = async input => {
    const message = await persistMessage(ctx, input);
    if (ctx.handlerReplies && message.role === roleFor(ctx.doc.side)) ctx.handlerReplies.push(message);
    return message;
  };
  ctx.stopSession = async (options = {}) => {
    ctx.terminal = { reason: 'state_stop_session', ...options };
    ctx.execution?.stop();
  };
  ctx.abort = (reason = 'aborted_by_user') => {
    const running = active.get(ctx.doc);
    if (running) {
      running.abortReason = reason;
      running.execution?.stop();
      running.controller?.abort(reason);
    }
  };
  ctx.runSubprompt = (entry, args, parent) => subprompt(ctx, entry, args, parent);
}

export async function initialize(ctx) {
  if (ctx.doc.engineInitialized) return;
  await ctx.runHook('after_thread_created');
  checkpoint(ctx, { engineInitialized: true, status: ctx.doc.status ?? { state: 'idle', since: 0, reason: null } });
}

function begin(ctx) {
  ctx.context = {};
  ctx.startIndex = ctx.doc.messages.length;
  ctx.pendingMetadata = [];
  ctx.controller = new AbortController();
  ctx.forced = ctx.terminal = ctx.abortReason = ctx.handoff = undefined;
  ctx.execution = {
    flowId: crypto.randomUUID(), stepCount: 0, sideAStepCount: 0, sideBStepCount: 0, stopped: false,
    get currentSide() { return ctx.doc.side; },
    get messageHistory() { return ctx.doc.messages; },
    promptPath: [], abortSignal: ctx.controller.signal,
    stop() { this.stopped = true; this.stoppedBy = ctx.doc.side; },
    forceTurn(side) {
      if (!['a','b'].includes(side)) throw new Error('Unknown side');
      ctx.forced = side;
    },
  };
  transition(ctx, 'running', null);
}

async function setSide(ctx, side) {
  ctx.doc.side = side;
  const spec = backing(ctx);
  ctx.prompt = spec.prompt ? await ctx.state.loadPrompt(spec.prompt) : null;
  ctx.execution.promptPath = spec.prompt ? [spec.prompt] : [];
}

async function invoke(ctx, entry, call, started, parent) {
  const record = hookCall(call);
  if (!started) {
    const progress = call.arguments?.[entry?.def.progressArgument];
    await ctx.runHook('tool_call_started', record, progress);
    ctx.emit?.({ type: 'tool_call_started', id: call.id, name: call.name, progress });
  }
  let result;
  try {
    if (!entry) throw new Error('Unknown or unavailable tool ' + call.name);
    result = await executeEntry(ctx, entry, call.arguments ?? {}, parent);
  } catch (error) {
    result = { status: 'error', error: String(error?.message ?? error) };
  }
  result = await ctx.runHook(result.status === 'error' ? 'after_tool_call_failure' : 'after_tool_call_success', record, result);
  await ctx.runHook('tool_call_done', record, result);
  ctx.emit?.({ type: 'tool_call_done', id: call.id, name: call.name, status: result.status });
  return result;
}

async function storeResult(ctx, call, result) {
  result = await ctx.runHook('before_store_tool_result', hookCall(call), result);
  const errorText = result.error_code ? JSON.stringify(result) : result.error ?? 'Tool failed';
  return persistMessage(ctx, { role: 'tool', name: call.name, tool_call_id: call.id, tool_status: result.status,
    prompt: ctx.prompt?.name ?? null, parent_id: ctx.frame?.parent ?? null, attachments: result.attachments,
    content: result.status === 'error' ? errorText : result.result ?? '' });
}

async function takeQueued(ctx, item) {
  let message;
  if (item.kind === 'message') {
    message = ctx.doc.messages.find(m => m.id === item.input.id) ?? await persistMessage(ctx, item.input);
  }
  // Claim before calling user code. An interrupted invocation is reported as
  // lost on the next wake, never replayed against external side effects.
  checkpoint(ctx, { queue: ctx.doc.queue.filter(q => q !== item) });
  if (item.kind === 'tool') {
    const call = { id: crypto.randomUUID(), name: item.name, arguments: item.args ?? {} };
    const caller = await persistMessage(ctx, { role: roleFor(ctx.doc.side), content: null, tool_calls: JSON.stringify([hookCall(call)]) });
    const result = await invoke(ctx, await lookupTool(ctx, call.name, {}, true), call, false, caller.id);
    await storeResult(ctx, call, result);
  }
  return message;
}

async function takeSameSide(ctx) {
  while (!ctx.execution.stopped && ctx.doc.queue.length) {
    const next = ctx.doc.queue[0];
    const side = next.kind === 'message' ? sideFor(next.input.role) : next.side;
    if (next.kind === 'turn') break;
    if (side !== ctx.doc.side || next.flowId !== ctx.execution.flowId) break;
    await takeQueued(ctx, next);
  }
}

async function step(ctx) {
  const exec = ctx.execution;
  exec.stepCount++;
  exec[ctx.doc.side === 'a' ? 'sideAStepCount' : 'sideBStepCount']++;
  const { id, response, tools, model, provider } = await modelStep(ctx);
  exec.abortSignal.throwIfAborted();
  const calls = response.toolCalls ?? [];
  const attachments = response.images?.map((image, i) => ({ name: 'image-' + (i + 1) + '.' + image.mediaType.split('/')[1],
    mimeType: image.mediaType, data: image.data }));
  const message = await persistMessage(ctx, {
    id, role: roleFor(ctx.doc.side), prompt: ctx.prompt.name, parent_id: ctx.frame?.parent ?? null,
    content: response.content ?? null, attachments,
    tool_calls: calls.length ? JSON.stringify(calls.map(hookCall)) : null,
    reasoning_content: response.reasoning ?? null,
    reasoning_details: response.reasoningDetails?.length ? JSON.stringify(response.reasoningDetails) : null,
    metadata: { model: model.name, usage: response.usage, provider: provider.name, response: response.metadata },
  });
  if (provider.getResponseMetadata) {
    const usage = response.usage ?? {};
    const summary = { model: model.model, responseId: response.metadata?.responseId ?? response.metadata?.id,
      finishReason: response.finishReason, usage: { promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens, totalTokens: usage.totalTokens } };
    const enrichment = Promise.resolve().then(() => provider.getResponseMetadata(summary, exec.abortSignal))
      .then(data => {
        if (data) checkpoint(ctx, { providerMetadata: { ...ctx.doc.providerMetadata, [message.id]: json(data) } });
      });
    ctx.pendingMetadata.push(enrichment.catch(error => {
      checkpoint(ctx, { lastMetadataError: { provider: provider.name, message: String(error?.message ?? error) } });
    }));
  }
  const results = [];
  for (const call of calls) {
    exec.abortSignal.throwIfAborted();
    const entry = ctx.prompt.toolChoice === 'none' ? undefined : tools.get(call.name);
    const result = await invoke(ctx, entry, call, true, message.id);
    await storeResult(ctx, call, result);
    results.push({ call, result });
  }
  return { message, results };
}

function mapped(binding, results) {
  const found = binding && results.find(({ call, result }) => call.name === binding.name && result.status === 'success');
  if (found) return { result: found.call.arguments?.[binding.messageProperty] ?? found.result.result,
    attachments: found.call.arguments?.[binding.attachmentsProperty] };
}

async function subprompt(ctx, entry, args, parent) {
  if (ctx.execution.promptPath.length >= 16) throw new Error('Subprompt nesting limit exceeded');
  const previous = { prompt: ctx.prompt, frame: ctx.frame, callerTool: ctx.callerTool };
  const path = ctx.execution.promptPath;
  ctx.prompt = entry.def;
  ctx.frame = { parent: parent ?? crypto.randomUUID(), arguments: args };
  ctx.callerTool = undefined;
  ctx.execution.promptPath = [...path, entry.name];
  try {
    const cfg = entry.config;
    const initial = args[cfg.initUserMessageProperty], files = args[cfg.initAttachmentsProperty];
    if (initial != null || files) await persistMessage(ctx, { role: roleFor(other(ctx.doc.side)),
      content: initial ?? '', attachments: files ? [].concat(files) : [], parent_id: ctx.frame.parent });
    const text = [];
    for (let i = 0; i < (ctx.prompt.maxSteps ?? limit) && ctx.execution.stepCount < limit; i++) {
      const { message, results } = await step(ctx);
      if (message.content && cfg.includeTextResponse !== false) text.push(message.content);
      for (const { call, result } of results) {
        if (result.status === 'error') {
          if (cfg.includeErrors !== false) text.push(result.error ?? 'Tool failed');
        } else if (cfg.includeToolCalls !== false) text.push(call.name + ': ' + (result.result ?? ''));
      }
      if (message.content || !results.length || ctx.execution.stopped) break;
    }
    return { status: 'success', result: text.join('\n') };
  } finally {
    Object.assign(ctx, previous);
    ctx.execution.promptPath = path;
  }
}

async function promptTurn(ctx) {
  const config = backing(ctx);
  for (let i = 1; !ctx.execution.stopped; i++) {
    await takeSameSide(ctx);
    if (ctx.execution.stopped) break;
    if (ctx.handoff) return { reason: 'handoff' };
    const { message, results } = await step(ctx);
    if (ctx.terminal) return { ...ctx.terminal, message };
    for (const [binding, reason] of [[config.sessionStop, 'session_stop'], [config.sessionFail, 'session_fail']]) {
      const payload = mapped(binding, results);
      if (payload) return { ...payload, reason, message };
    }
    const status = mapped(config.sessionStatus, results);
    if (status?.result) await updateChildStatus(ctx, status.result);
    if (ctx.execution.stopped) break;
    if (ctx.handoff) return { reason: 'handoff', message };
    if (results.some(({ call, result }) => call.name === config.stopTool && result.status === 'success')) return { reason: 'stop_tool', message };
    if (!results.length && config.stopOnResponse !== false && ctx.prompt.toolChoice !== 'required') return { reason: 'stop_on_response', message };
    if (i >= config.maxSteps) return { reason: 'max_side_steps', message };
    if (ctx.execution.stepCount >= limit) return { reason: 'max_total_steps', message };
  }
  return ctx.terminal ?? { reason: ctx.abortReason ?? 'aborted' };
}

async function changeAgent(ctx, message) {
  const { entry, args } = ctx.handoff;
  ctx.handoff = null;
  ctx.agent = entry.def;
  const packageId = entry.def.__package?.packageId ?? ctx.doc.packageId;
  checkpoint(ctx, { agentId: packageId + '/' + entry.def.name, packageId, arguments: args });
  await setSide(ctx, entry.def.sideA.human ? 'b' : 'a');
  const text = args[entry.config.initUserMessageProperty];
  const files = args[entry.config.initAttachmentsProperty];
  if (text != null || files) return persistMessage(ctx, { role: roleFor(other(ctx.doc.side)), content: text ?? '', attachments: files && [].concat(files) });
  return message;
}

async function run(ctx, item) {
  const side = item.kind === 'message' ? sideFor(item.input.role) : item.side;
  await setSide(ctx, side);
  let message = await takeQueued(ctx, item);
  if (item.kind === 'turn' && item.messageId) message = await ctx.state.getMessage(item.messageId);
  let turns = 0;
  while (!ctx.execution.stopped) {
    const config = backing(ctx);
    if (config.human) return { reason: 'awaiting_human', parked: true };
    let outcome;
    if (config.handler) {
      if (!message) return { reason: 'handler_idle' };
      const handler = await ctx.registry.get('handlers', config.handler, ctx.doc.packageId);
      if (!handler) throw new Error('Unknown handler ' + config.handler);
      ctx.handlerReplies = [];
      try {
        await handler.execute(ctx.state, message);
        const replies = ctx.handlerReplies;
        outcome = { reason: 'handler_idle', message: replies[0] };
        for (const reply of replies.slice(1)) enqueue(ctx, { kind: 'message', input: reply });
      } finally { ctx.handlerReplies = null; }
    } else {
      outcome = await promptTurn(ctx);
    }
    if (ctx.terminal) return ctx.terminal;
    if (ctx.execution.stopped) return { reason: ctx.abortReason ?? 'aborted' };
    if (outcome.reason === 'handoff') { message = await changeAgent(ctx, outcome.message); continue; }
    if (['session_stop', 'session_fail', 'max_total_steps', 'max_side_steps'].includes(outcome.reason)) return outcome;
    turns++;
    if (turns >= 2 * (ctx.agent.maxSessionTurns ?? Infinity)) return { reason: 'max_session_turns' };
    if (ctx.execution.stepCount >= limit || turns >= 2 * limit) return { reason: 'max_total_steps' };
    if (config.handler && !outcome.message && !ctx.forced) return outcome;
    const forced = ctx.forced;
    ctx.forced = undefined;
    const next = forced ?? other(ctx.doc.side);
    if ((next === 'a' ? ctx.agent.sideA : ctx.agent.sideB).human) {
      return { ...outcome, reason: forced ? 'forced_human_turn' : outcome.reason, parked: true };
    }
    message = outcome.message;
    await setSide(ctx, next);
  }
  return ctx.terminal ?? { reason: ctx.abortReason ?? 'aborted' };
}

export async function drain(ctx) {
  if (active.has(ctx.doc)) return;
  claim(ctx);
  try {
    if (ctx.doc.status?.state === 'running') transition(ctx, 'failed', 'execution_lost');
    while (!ctx.doc.terminated && ctx.doc.queue.length) {
      const item = ctx.doc.queue[0];
      begin(ctx);
      let outcome;
      try {
        outcome = await run(ctx, item);
      } catch (error) {
        if (ctx.controller.signal.aborted) outcome = { reason: ctx.abortReason === 'terminated' ? 'aborted' : ctx.abortReason ?? 'aborted' };
        else {
          const result = String(error?.message ?? error);
          checkpoint(ctx, { lastError: { origin: error?.origin ?? 'runtime', message: result, flowId: ctx.execution.flowId } });
          outcome = { reason: 'step_error', result };
        }
        if (ctx.doc.queue.includes(item)) checkpoint(ctx, { queue: ctx.doc.queue.filter(q => q !== item) });
      } finally {
        await Promise.allSettled(ctx.pendingMetadata);
        ctx.execution = ctx.prompt = ctx.frame = null;
        ctx.context = {};
      }
      const state = failed.has(outcome.reason) ? 'failed' : 'idle';
      transition(ctx, state, outcome.reason);
      if (ctx.doc.parentId && !ctx.doc.terminated) {
        await finishChild(ctx, { status: outcome.parked ? 'awaiting_human' : state, result: outcome.result,
          attachments: outcome.attachments, notifyParent: outcome.notifyParent });
        if (outcome.status) await updateChildStatus(ctx, outcome.status);
      }
    }
  } finally { release(ctx); }
}
