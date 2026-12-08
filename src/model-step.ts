import { createProvider, hookCall, providerHistory, readStream, renderPrompt } from './provider';
import { promptTools, providerTools, requireVariables } from './engine-tools';

function visibleHistory(ctx) {
  const depth = ctx.execution.promptPath.length - 1;
  const parent = ctx.frame?.parent;
  const eligible = ctx.doc.messages.filter((m, i) => {
    if (i < ctx.startIndex && !ctx.prompt.includeChat) return false;
    if (i < ctx.startIndex && !ctx.prompt.includePastTools && (m.role === 'tool' || m.tool_calls)) return false;
    if (m.status === 'failed' || m.metadata?.status_kind) return false;
    if ((m.depth ?? 0) === depth) return !depth || m.parent_id === parent;
    return depth && ctx.prompt.includeChat && (m.depth ?? 0) < depth;
  });
  return ctx.prompt.historyLimit ? eligible.slice(-ctx.prompt.historyLimit) : eligible;
}

// Parse only complete top-level members. Nested strings with the same key
// and commas/quotes inside JSON strings cannot trigger early progress.
function partialProgress(text, name) {
  let quoted = false, escaped = false, depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
    if ((depth === 1 && c === ',') || depth === 0 && c === '}') {
      try {
        const obj = JSON.parse(c === ',' ? text.slice(0, i) + '}' : text.slice(0, i + 1));
        if (typeof obj[name] === 'string') return obj[name];
      } catch { /* A later delta can finish this object. */ }
    }
  }
}

// Hooks use the LLMMessage field names. At the provider boundary, restore
// the protocol's structured calls and linkage from the transformed snapshot.
function asHookMessage({ toolCalls, toolCallId, toolName, reasoning, ...message }: Record<string, any>) {
  if (toolCalls) message.tool_calls = toolCalls.map(hookCall);
  if (toolCallId) message.tool_call_id = toolCallId;
  if (toolName) message.name = toolName;
  if (reasoning != null) message.reasoning_content = reasoning;
  return message;
}

function asProviderMessage({ tool_calls, tool_call_id, name, reasoning_content, ...message }) {
  if (tool_calls) message.toolCalls = tool_calls.map(call => ({
    id: call.id, name: call.function.name, arguments: JSON.parse(call.function.arguments),
    ...(call.extraContent && { extraContent: call.extraContent }),
  }));
  if (tool_call_id) message.toolCallId = tool_call_id;
  if (name && message.role === 'tool') message.toolName = name;
  if (reasoning_content != null) message.reasoning = reasoning_content;
  return message;
}

export async function modelStep(ctx) {
  const prompt = ctx.prompt;
  await requireVariables(ctx, prompt);
  const variables = { ...ctx.doc.arguments, ...ctx.frame?.arguments };
  const system = await ctx.runHook('after_system_message', await renderPrompt(ctx, prompt, variables));
  const history = await ctx.runHook('filter_messages', structuredClone(visibleHistory(ctx)));
  const first = await ctx.registry.get('models', prompt.model, ctx.doc.packageId);
  if (!first) throw new Error('Unknown model ' + prompt.model);
  const signal = ctx.execution.abortSignal;
  let failure;
  for (const name of [null, ...first.fallbacks ?? []]) {
    const id = crypto.randomUUID();
    let partial = '';
    signal.throwIfAborted();
    const model = name ? await ctx.registry.get('models', name, ctx.doc.packageId) : first;
    if (!model) continue;
    try {
      const provider = await createProvider(ctx.state, model.provider);
      const tools = model.capabilities?.supportsToolCalls === false ? new Map() : await promptTools(ctx, provider, model);
      const formatted = await providerHistory(ctx, history, model, system);
      const filtered = await ctx.runHook('prefilter_llm_history', formatted.map(asHookMessage));
      const messages = filtered.map(asProviderMessage);
      const reasoning = prompt.reasoning && Object.fromEntries(Object.entries(prompt.reasoning).filter(([k]) => k !== 'include'));
      const request = { model: model.model, messages, tools: providerTools(tools), toolChoice: prompt.toolChoice,
        parallelToolCalls: prompt.parallelToolCalls, reasoning, signal,
        providerOptions: { ...model.providerOptions, ...prompt.providerOptions } };
      for (const key of ['maxOutputTokens','temperature','topP','topK','stopSequences','responseFormat']) {
        if (prompt[key] !== undefined || model[key] !== undefined) request[key] = prompt[key] ?? model[key];
      }
      const started = new Set();
      async function start(call, progress) {
        if (started.has(call.id)) return;
        started.add(call.id);
        await ctx.runHook('tool_call_started', hookCall(call), progress);
        ctx.emit?.({ type: 'tool_call_started', id: call.id, name: call.name, progress });
      }
      const response = provider.stream ? await readStream(await provider.stream(request), signal, async (chunk, call) => {
        if (chunk.type === 'content-delta' || chunk.type === 'reasoning-delta') {
          if (chunk.type === 'content-delta') partial += chunk.delta;
          ctx.emit?.({ type: chunk.type === 'content-delta' ? 'message_chunk' : 'reasoning_chunk',
            message_id: id, chunk: chunk.delta, depth: ctx.execution.promptPath.length - 1 });
        }
        if (!call || started.has(call.id)) return;
        const key = tools.get(call.name)?.def.progressArgument;
        if (!key || chunk.type === 'tool-call-done') return start(call, key ? call.arguments?.[key] : undefined);
        if (chunk.type === 'tool-call-delta' && /[,}]/.test(chunk.argumentsDelta)) {
          const progress = partialProgress(call.text, key);
          if (progress !== undefined) await start(call, progress);
        }
      }) : await provider.generate(request);
      signal.throwIfAborted();
      if (response.finishReason === 'error') throw new Error('Provider reported a failed generation');
      for (const call of response.toolCalls ?? []) await start(call, call.arguments?.[tools.get(call.name)?.def.progressArgument]);
      return { id, response, tools, model, provider };
    } catch (error) {
      if (partial) {
        await ctx.injectMessage({ id, role: ctx.doc.side === 'a' ? 'assistant' : 'user', content: partial,
          status: 'failed', parent_id: ctx.frame?.parent ?? null, prompt: prompt.name });
      }
      signal.throwIfAborted();
      failure = error;
    }
  }
  throw failure ?? new Error('No usable model');
}
