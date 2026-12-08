import { Buffer } from 'node:buffer';
import { checkpoint, json, micros, own } from './state-storage';
import { scopedVariables } from './state-env';

const registry = ctx => ctx.doc.children ?? [];
const childRef = ctx => ctx.doc.reference ?? ctx.doc.id;
const parentRole = ctx => ctx.doc.parentSide === 'b' ? 'assistant' : 'user';
const ok = result => ({ status: 'success', result: typeof result === 'string' ? result : JSON.stringify(result) });
const err = message => ({ status: 'error', error: message });

export async function relationships(ctx, side = ctx.doc.side, { includeHidden = true } = {}) {
  const definitions = (side === 'b' ? ctx.agent.sideB : ctx.agent.sideA)?.subagents ?? [];
  const result = [];
  for (const def of definitions) {
    if (def.hidden && !includeHidden) continue;
    if (def.optional) {
      const flag = await ctx.state.env(def.optional).catch(() => undefined);
      if (!/^(true|1|yes)$/i.test(flag ?? '')) continue;
    }
    result.push({ ...def, as: def.as ?? def.agent.split('/').at(-1) });
  }
  return result;
}

function patchChild(ctx, reference, patch) {
  const children = registry(ctx);
  const entry = children.find(child => child.reference === reference);
  if (!entry || (entry.status === 'terminated' && patch.status !== 'terminated')) return;
  checkpoint(ctx, { children: children.map(child => child === entry ? { ...child, ...patch } : child) });
}

export function receiveChildStatus(ctx, reference, status) {
  if (typeof status !== 'string' || !status.trim()) throw new Error('Expected child status');
  patchChild(ctx, reference, { status });
}

export async function updateChildStatus(ctx, status) {
  if (!ctx.doc.parentId) return;
  await ctx.host.callThread(ctx.doc.parentId, 'childStatus', [childRef(ctx), status]);
}

async function transfer(ctx, target, paths = []) {
  const refs = [];
  for (const input of [].concat(paths ?? [])) {
    const path = typeof input === 'string' ? input : input.path;
    const record = await ctx.state.statFile(path);
    const data = await ctx.state.readFile(path);
    if (!record || !data) throw new Error('Missing attachment: ' + path);
    const id = crypto.randomUUID();
    const localPath = '/attachments/' + id + '/' + record.name;
    await ctx.host.callThread(target, 'writeFile', [localPath, Buffer.from(data).toString('base64'), record.mimeType,
      { width: record.width, height: record.height, metadata: record.metadata }]);
    refs.push(json({ id, type: 'file', path: localPath, name: record.name, mimeType: record.mimeType, size: record.size,
      height: record.height, width: record.width, description: input.description }));
  }
  return refs;
}

export async function notifyParent(ctx, content, paths = []) {
  if (typeof content !== 'string' || !content.trim()) throw new Error('Expected parent notification text');
  if (!ctx.doc.parentId) return;
  const attachments = await transfer(ctx, ctx.doc.parentId, paths);
  const reference = childRef(ctx);
  await ctx.host.sendMessage(ctx.doc.parentId, { role: parentRole(ctx), content, silent: true, attachments, subagent_id: reference,
    metadata: { subagent_id: reference, forwarded_from: ctx.doc.id } });
}

// A wait is keyed by the inbound ID chosen before enqueue. Its correlation
// survives message transformations, deletion and a pause for human input.
export function registerChildSession(ctx, id) {
  if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Invalid child session ID');
  if (!Object.hasOwn(ctx.doc.childSessions ?? {}, id)) {
    checkpoint(ctx, { childSessions: { ...ctx.doc.childSessions, [id]: { phase: 'queued' } } });
  }
}

export function forgetChildSession(ctx, id) {
  const sessions = { ...ctx.doc.childSessions };
  if (!Object.hasOwn(sessions, id)) return;
  delete sessions[id];
  checkpoint(ctx, { childSessions: sessions });
}

export async function finishChild(ctx, { status = 'idle', result, attachments, notifyParent: notify }: { status?: string; result?: unknown; attachments?: string[]; notifyParent?: boolean | string } = {}) {
  if (!ctx.doc.parentId) return;
  const sessions = { ...ctx.doc.childSessions };
  const active = Object.keys(sessions).filter(id => sessions[id].phase === 'active');
  if (active.length && status !== 'awaiting_human') {
    for (const id of active) sessions[id] = { phase: 'done', status, result: result ?? '' };
    checkpoint(ctx, { childSessions: sessions });
  }
  await updateChildStatus(ctx, ctx.doc.terminated ? 'terminated' : status);
  if (typeof notify === 'string') await notifyParent(ctx, notify);
  if (ctx.doc.terminated || ctx.doc.parentCommunication === 'explicit' || notify === false || status === 'awaiting_human' || result == null) return;
  const prefix = status === 'failed' ? 'has failed with the following error:' : 'has returned the following result:';
  await notifyParent(ctx, 'Subagent (reference: ' + childRef(ctx) + ') ' + prefix + '\n\n' + result, attachments);
}

async function deliver(ctx, entry, content, paths, wait) {
  const id = crypto.randomUUID();
  const attachments = await transfer(ctx, entry.reference, paths);
  const metadata = { subagent_id: entry.reference, forwarded_from: ctx.doc.id };
  if (wait) await ctx.host.callThread(entry.reference, 'registerChildSession', [id]);
  try {
    const prior = registry(ctx).find(child => child.reference === entry.reference)?.status;
    patchChild(ctx, entry.reference, { status: 'running' });
    try {
      await ctx.host.sendMessage(entry.reference, { id, role: 'user', content: content ?? '', attachments, metadata });
    } catch (error) {
      patchChild(ctx, entry.reference, { status: prior ?? 'idle' });
      throw error;
    }
    if (!wait) return ok({ reference: entry.reference });
    let delay = 20;
    while (!ctx.doc.terminated && !ctx.execution?.abortSignal?.aborted) {
      const response = await ctx.host.callThread(entry.reference, 'childResult', [id]);
      if (response) return response.status === 'failed' ? err(response.result || 'Child failed') : ok(response.result);
      await new Promise(resolve => setTimeout(resolve, delay));
      delay = Math.min(1000, delay * 2);
    }
    return err('Parent stopped while awaiting child');
  } finally {
    if (wait) await ctx.host.callThread(entry.reference, 'forgetChildSession', [id]);
  }
}

async function childEnv(ctx, agent, packageId, rel) {
  const scoped = await scopedVariables(ctx, agent, packageId);
  const keys = new Set([...(rel.scopedEnv ?? []), ...(rel.immediate?.scopedEnv ?? [])]);
  const env = Object.create(null);
  const envTypes = Object.create(null);
  for (const name of new Set([...Object.keys(ctx.doc.env ?? {}), ...keys])) {
    if (scoped.has(name) && !keys.has(name)) continue;
    const value = await ctx.state.env(name).catch(() => undefined);
    if (value != null) {
      env[name] = value;
      envTypes[name] = await ctx.state.envType(name);
    }
  }
  for (const [key, decl] of scoped) {
    if (decl.required && !Object.hasOwn(env, key) && !Object.hasOwn(agent.env ?? {}, key)) throw new Error('subagent_env_required: ' + key);
  }
  return { env, envTypes, scopedEnv: [...keys].filter(name => Object.hasOwn(env, name)) };
}

async function spawn(ctx, rel, side, input, immediate = false) {
  const agent = await ctx.registry.get('agents', rel.agent, ctx.doc.packageId);
  if (!agent) throw new Error('Unknown subagent: ' + rel.agent);
  const packageId = agent.__package?.packageId ?? ctx.doc.packageId;
  const prompt = agent.sideA?.prompt ? await ctx.registry.get('prompts', agent.sideA.prompt, packageId) : null;
  let args = input.arguments ?? {};
  if (prompt?.requiredSchema) {
    const parsed = await prompt.requiredSchema.safeParseAsync(args);
    if (!parsed.success) throw Object.assign(new Error('subagent_arguments_required: ' + parsed.error.message), { code: 'subagent_arguments_required' });
    args = parsed.data;
  }
  const content = own(input.arguments, rel.initUserMessageProperty) ?? input.message ?? input.name;
  const paths = own(input.arguments, rel.initAttachmentsProperty) ?? input.attachments;
  const env = await childEnv(ctx, agent, packageId, rel);
  const existing = registry(ctx).filter(c => c.relationship === rel.as && c.status !== 'terminated');
  if (existing.length >= (rel.maxInstances ?? Infinity)) {
    if (rel.blocking && rel.maxInstances === 1) return deliver(ctx, existing[0], content, paths, true);
    throw new Error('Maximum instances reached. Use subagent_message to message an existing instance.');
  }
  const reference = crypto.randomUUID();
  const threadName = own(args, rel.initAgentNameProperty) ?? input.name ?? rel.as;
  const parentCommunication = rel.parentCommunication ?? 'implicit';
  const entry = json({ reference, relationship: rel.as, name: rel.agent, title: agent.title,
    description: rel.description ?? agent.toolDescription ?? agent.description ?? '', blocking: !!rel.blocking, threadName,
    createdAt: micros(), initialArguments: args, status: 'idle', parentCommunication });
  // Reserve the cap slot before crossing an asynchronous host boundary.
  checkpoint(ctx, { children: [...registry(ctx), entry] });
  try {
    await ctx.host.createThread({ threadId: reference, reference, packageId, agentId: rel.agent, ownerId: ctx.doc.ownerId,
      arguments: json(args), parentId: ctx.doc.id, parentSide: side, relationship: rel.as, parentCommunication, name: threadName, ...env });
  } catch (error) {
    checkpoint(ctx, { children: registry(ctx).filter(child => child.reference !== reference) });
    throw error;
  }
  if (ctx.runHook) {
    const child = await ctx.state.getChildThread(reference);
    await ctx.runHook('after_subagent_created', child);
  }
  if (immediate) return ok({ reference });
  return deliver(ctx, entry, content, paths, rel.blocking);
}

export async function runSubagentTool(ctx, name, args, side = ctx.doc.side, options = {}) {
  try {
    if (ctx.doc.terminated) throw new Error('Thread terminated');
    const enabled = await relationships(ctx, side, options);
    if (name === 'subagents') return ok(registry(ctx).filter(entry => enabled.some(rel => rel.as === entry.relationship)));
    if (name === 'subagent_create') {
      if (typeof args.name !== 'string' || !args.name.trim()) throw new Error('A non-empty child name is required');
      const rel = enabled.find(r => r.as === args.agent);
      if (!rel) throw new Error('Undeclared or disabled relationship: ' + args.agent);
      return await spawn(ctx, rel, side, args);
    }
    if (name === 'subagent_message') {
      const entry = registry(ctx).find(e => e.reference === args.reference);
      if (!entry || entry.status === 'terminated' || !enabled.some(r => r.as === entry.relationship)
        || (args.agent != null && entry.relationship !== args.agent)) throw new Error('Unknown or disabled child reference');
      const content = args.message ?? args.content;
      if (typeof content !== 'string') throw new Error('Expected a child message');
      return await deliver(ctx, entry, content, args.attachments, false);
    }
    throw new Error('Unknown lifecycle tool: ' + name);
  } catch (error) {
    return { ...err(error.message), ...(error.code && { error_code: error.code }) };
  }
}

export async function spawnImmediate(ctx) {
  for (const side of ['a', 'b']) {
    for (const rel of await relationships(ctx, side)) {
      if (!rel.immediate || registry(ctx).some(entry => entry.relationship === rel.as)) continue;
      const name = rel.immediate.nameEnv ? await ctx.state.env(rel.immediate.nameEnv).catch(() => undefined) : undefined;
      await spawn(ctx, rel, side, { name }, true);
    }
  }
}
