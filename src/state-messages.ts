import { Buffer } from 'node:buffer';
import { checkpoint, json, micros, own } from './state-storage';

async function attachments(ctx, inputs) {
  if (!inputs?.length) return null;
  const refs = [];
  for (const item of inputs) {
    const id = item.id ?? crypto.randomUUID();
    let record;
    if (typeof item.data === 'string') {
      const name = item.name?.split('/').pop() || 'attachment';
      record = await ctx.state.writeFile('/attachments/' + id + '/' + name, Buffer.from(item.data, 'base64'), item.mimeType, item);
    } else {
      record = await ctx.state.statFile(typeof item === 'string' ? item : item.path);
    }
    if (!record || record.isDirectory) throw new Error('Attachment file missing');
    const { path, name, size, mimeType, height, width } = record;
    refs.push(json({ id, type: 'file', path, name, size, mimeType, height, width, description: item.description }));
  }
  return refs;
}

export async function persistMessage(ctx, input) {
  if (own(ctx.doc.childSessions, input.id)?.phase === 'queued') {
    checkpoint(ctx, { childSessions: { ...ctx.doc.childSessions, [input.id]: { phase: 'active' } } });
  }
  const depth = Math.max(0, (ctx.execution?.promptPath?.length ?? 1) - 1);
  const message = json({ id: crypto.randomUUID(), name: null, content: null, tool_calls: null, tool_call_id: null,
    tool_status: null, status: 'completed', reasoning_content: null, reasoning_details: null, prompt: null,
    created_at: micros(), parent_id: null, depth, silent: false, metadata: {}, ...input,
    attachments: await attachments(ctx, input.attachments) });
  const transformed = json(await ctx.runHook?.('before_create_message', message) ?? message);
  if (!transformed.id || ctx.doc.messages.some(m => m.id === transformed.id)) throw new Error('Invalid or duplicate message ID');
  checkpoint(ctx, { messages: [...ctx.doc.messages, transformed] });
  ctx.emit?.({ type: 'message_data', message_id: transformed.id, depth: transformed.depth, data: transformed });
  await after(ctx, 'after_create_message', transformed);
  return json(transformed);
}

async function after(ctx, name, message) {
  try {
    await ctx.runHook?.(name, json(message));
  } catch (error) {
    ctx.onHookError?.(name, error);
  }
}

export function messageMethods(ctx) {
  return {
    async getMessage(id) { return json(ctx.doc.messages.find(m => m.id === id) ?? null); },
    async getMessages({ limit, offset = 0, order = 'desc', includeSilent = false, maxDepth }: { limit?: number; offset?: number; order?: string; includeSilent?: boolean; maxDepth?: number } = {}) {
      if (![limit, offset, maxDepth].every(n => n === undefined || (Number.isInteger(n) && n >= 0))) throw new Error('Invalid message pagination');
      if (order !== 'asc' && order !== 'desc') throw new Error('Invalid message order');
      const rows = ctx.doc.messages.filter(m => (includeSilent || !m.silent) && (maxDepth == null || (m.depth ?? 0) <= maxDepth));
      if (order === 'desc') rows.reverse();
      const page = rows.slice(offset, limit === undefined ? undefined : offset + limit);
      return { messages: json(page), hasMore: offset + page.length < rows.length, total: rows.length };
    },
    injectMessage(input) {
      return ctx.injectMessage ? ctx.injectMessage(input) : persistMessage(ctx, input);
    },
    async updateMessage(id, input) {
      if (!ctx.doc.messages.some(m => m.id === id)) throw new Error('Unknown message: ' + id);
      const updates = json(await ctx.runHook?.('before_update_message', id, json(input)) ?? input);
      const old = ctx.doc.messages.find(m => m.id === id);
      if (!old) throw new Error('Message removed before update: ' + id);
      const updated = { ...old, ...updates, id: old.id, role: old.role, metadata: { ...old.metadata, ...updates.metadata } };
      checkpoint(ctx, { messages: ctx.doc.messages.map(m => m === old ? updated : m) });
      ctx.emit?.({ type: 'message_data', message_id: updated.id, depth: updated.depth, data: updated });
      await after(ctx, 'after_update_message', updated);
      return json(updated);
    },
    async deleteMessage(id) {
      const target = ctx.doc.messages.find(m => m.id === id);
      if (!target) return false;
      const calls = new Set((JSON.parse(target.tool_calls || '[]') ?? []).map(c => c.id));
      const messages = ctx.doc.messages.filter(m => m !== target && !(m.role === 'tool' && (m.parent_id === id || calls.has(m.tool_call_id))));
      const keep = new Set(messages.flatMap(m => (m.attachments ?? []).map(ref => ref.path)));
      const files = { ...ctx.doc.files };
      for (const message of ctx.doc.messages.filter(m => !messages.includes(m))) {
        for (const ref of message.attachments ?? []) if (!keep.has(ref.path)) delete files[ref.path];
      }
      checkpoint(ctx, { messages, files });
      return true;
    },
    async queueMessage(message) {
      if (ctx.doc.terminated) throw new Error('Thread terminated');
      if (!['user','assistant'].includes(message.role)) throw new Error('Invalid queued message role');
      if (ctx.queueMessage) await ctx.queueMessage(json(message));
      else await ctx.host.sendMessage(ctx.doc.id, json(message));
    },
  };
}
