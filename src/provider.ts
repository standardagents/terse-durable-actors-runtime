import type { ContentPart, ProviderMessage, ProviderAssistantMessage } from '@standardagents/spec';
import { Buffer } from 'node:buffer';

async function resolveValue(state, source, trusted = false) {
  if (!source || typeof source !== 'object') return source;
  if (source.type === 'const') return source.value;
  if (source.type === 'env') {
    const read = trusted ? state.instanceEnv?.bind(state) : state.env.bind(state);
    let resolved;
    try { resolved = await read?.(source.name); }
    catch (error) {
      if (!String(error.message).startsWith('Undefined environment variable:')) throw error;
    }
    const value = resolved ?? source.default;
    if (value == null && source.required) throw new Error('Missing provider variable ' + source.name);
    if (value == null) return undefined;
    if (source.valueType === 'number') return Number(value);
    if (source.valueType === 'boolean') return value === true || value === 'true';
    return value;
  }
  const result = {};
  for (const [key, leaf] of Object.entries(source)) {
    const value = await resolveValue(state, leaf, trusted);
    if (value !== undefined) result[key] = value;
  }
  return result;
}

export async function createProvider(state, factory) {
  const config: Record<string, unknown> = {};
  const slots = factory.configSlots ?? {};
  const extension = factory.providerDefinition;
  const overrides = extension?.config ?? {};
  for (const key of new Set([...Object.keys(slots), ...Object.keys(overrides)])) {
    const slot = slots[key] ?? {};
    const source = overrides[key] ?? (slot.defaultEnv ? {
      type: 'env', name: slot.defaultEnv, default: slot.default, valueType: slot.type,
    } : slot.default);
    // Destinations share a trust boundary with inherited credentials.
    const value = await resolveValue(state, source, slot.type === 'url' || key === 'baseUrl');
    if (value !== undefined) config[key] = value;
    else if (slot.required) throw new Error('Missing provider configuration for ' + key);
  }
  if (extension?.createFetch) {
    config.fetch = await extension.createFetch({ providerName: extension.name, state, config });
  }
  return factory(config, { state });
}

export async function decide(state, { provider: factory, ...request }) {
  const provider = await createProvider(state, factory);
  if (provider.kind !== 'decision' || typeof provider.decide !== 'function') {
    throw new Error('Expected a decision provider');
  }
  request.signal?.throwIfAborted();
  return provider.decide(request);
}

export function hookCall(call) {
  return { id: call.id, type: 'function', function: {
    name: call.name, arguments: JSON.stringify(call.arguments ?? {}),
  }, ...(call.extraContent && { extraContent: call.extraContent }) };
}

export async function renderPrompt(ctx, prompt, variables, ancestors = []) {
  if (ancestors.includes(prompt.name)) throw new Error('Circular prompt include: ' + [...ancestors, prompt.name].join(' -> '));
  const parts = typeof prompt.prompt === 'string' ? [{ type: 'text', content: prompt.prompt }] : prompt.prompt;
  let text = '';
  for (const part of parts) {
    if (part.type === 'include') {
      const included = await ctx.registry.get('prompts', part.prompt, ctx.doc.packageId);
      if (!included) throw new Error('Missing included prompt ' + part.prompt);
      text += await renderPrompt(ctx, included, variables, [...ancestors, prompt.name]);
    } else if (part.type === 'env') {
      const name = part.property;
      // Runtime-only transfers and secret variables never enter model context.
      if (!ctx.doc.scopedEnv?.includes(name) && await ctx.state.envType(name) === 'text') {
        text += await ctx.state.env(name);
      }
    } else {
      text += part.content.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (match, key) => {
        const value = key.split('.').reduce((obj, field) => obj && Object.hasOwn(obj, field) ? obj[field] : undefined, variables);
        return value == null ? match : typeof value === 'object' ? JSON.stringify(value) : String(value);
      });
    }
  }
  return text;
}

async function withFiles(state, message, imagesAllowed) {
  const parts: ContentPart[] = message.content ? [{ type: 'text', text: message.content }] : [];
  for (const ref of message.attachments ?? []) {
    const isImage = ref.mimeType?.startsWith('image/');
    if (isImage && !imagesAllowed) {
      parts.push({ type: 'text', text: '[Image: ' + ref.path + ']' });
      continue;
    }
    const bytes = await state.readFile(ref.path);
    if (bytes != null) parts.push({ type: isImage ? 'image' : 'file',
      data: Buffer.from(bytes).toString('base64'), mediaType: ref.mimeType, ...(!isImage && { filename: ref.name }) });
  }
  return parts;
}

export async function providerHistory(ctx, history, model, system) {
  const prompt = ctx.prompt;
  const own = ctx.doc.side === 'a' ? 'assistant' : 'user';
  const messages: ProviderMessage[] = [{ role: 'system', content: system }];
  const ownCalls = new Set();
  for (const [index, message] of history.entries()) {
    const imagesAllowed = model.capabilities?.supportsImages === true &&
      history.length - index <= (prompt.recentImageThreshold ?? 10);
    if (message.role === 'tool') {
      if (!ownCalls.has(message.tool_call_id)) continue;
      const content = message.tool_status === 'error' ? { type: 'error', error: message.content ?? '' }
        : message.attachments?.length ? await withFiles(ctx.state, message, imagesAllowed) : message.content ?? '';
      messages.push({ role: 'tool', toolCallId: message.tool_call_id, toolName: message.name, content });
    } else if (message.role === own) {
      const msg: ProviderAssistantMessage = { role: 'assistant', content: message.content };
      if (message.tool_calls) {
        msg.toolCalls = JSON.parse(message.tool_calls).map(call => {
          ownCalls.add(call.id);
          return { id: call.id, name: call.function.name, arguments: JSON.parse(call.function.arguments), ...(call.extraContent && { extraContent: call.extraContent }) };
        });
      }
      if (prompt.reasoning?.include !== false) {
        if (message.reasoning_content != null) msg.reasoning = message.reasoning_content;
        if (message.reasoning_details && message.metadata?.model === model.name) msg.reasoningDetails = JSON.parse(message.reasoning_details);
      }
      messages.push(msg);
    } else if (message.role === 'system') {
      messages.push({ role: 'system', content: message.content ?? '' });
    } else if (message.content || message.attachments?.length) {
      messages.push({ role: 'user', content: message.attachments?.length
        ? await withFiles(ctx.state, message, imagesAllowed) : message.content });
    }
  }
  return messages;
}

export async function readStream(chunks, signal, onChunk) {
  const calls = new Map();
  const images = new Map();
  let content = '', reasoning = '', finish;
  for await (const chunk of chunks) {
    signal?.throwIfAborted();
    switch (chunk.type) {
      case 'content-delta': content += chunk.delta; break;
      case 'reasoning-delta': reasoning += chunk.delta; break;
      case 'tool-call-start':
        if (calls.has(chunk.id)) throw new Error('Duplicate streamed tool call ' + chunk.id);
        calls.set(chunk.id, { id: chunk.id, name: chunk.name, text: '' }); break;
      case 'tool-call-delta': calls.get(chunk.id).text += chunk.argumentsDelta; break;
      case 'tool-call-done': Object.assign(calls.get(chunk.id), { arguments: chunk.arguments, extraContent: chunk.extraContent }); break;
      case 'image-done': images.set(chunk.index, chunk.image); break;
      case 'error': throw Object.assign(new Error(chunk.error), { code: chunk.code });
      case 'finish': finish = chunk; break;
    }
    await onChunk?.(chunk, calls.get(chunk.id));
  }
  signal?.throwIfAborted();
  if (!finish || finish.finishReason === 'error') throw new Error('Provider stream ended without a successful finish');
  return { content: content || null, reasoning: reasoning || null, reasoningDetails: finish.reasoningDetails,
    usage: finish.usage, images: [...images.values()], finishReason: finish.finishReason,
    toolCalls: [...calls.values()].map(({ text, ...call }) => ({ ...call, arguments: call.arguments ?? JSON.parse(text || '{}') })) };
}
