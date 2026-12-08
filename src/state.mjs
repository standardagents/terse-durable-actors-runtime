import { fileMethods } from './state-files.mjs';
import { messageMethods } from './state-messages.mjs';
import { effectMethods } from './state-effects.mjs';
import { envMethods } from './state-env.mjs';
import { notifyParent, updateChildStatus } from './state-children.mjs';
import { remoteState } from './state-rpc.mjs';
import { checkpoint, json, micros, own, resourceMethods } from './state-storage.mjs';

export { persistMessage } from './state-messages.mjs';
export { runDueEffects, nextEffectAt } from './state-effects.mjs';
export { relationships, runSubagentTool, spawnImmediate, finishChild, updateChildStatus } from './state-children.mjs';
export { callRemoteState } from './state-rpc.mjs';

export async function createState(ctx) {
  const { doc } = ctx;
  if (!doc.createdAt) checkpoint(ctx, { createdAt: micros() });
  function active() {
    if (doc.terminated) throw new Error('Thread terminated');
  }
  const state = {
    ...fileMethods(ctx), ...messageMethods(ctx), ...effectMethods(ctx), ...envMethods(ctx),
    get threadId() { return doc.id; },
    get agentId() { return doc.agentId; },
    get createdAt() { return doc.createdAt < 1e14 ? doc.createdAt * 1000 : doc.createdAt; },
    get userId() { return doc.ownerId ?? null; },
    get arguments() { return json(doc.arguments ?? {}); },
    get children() { return json(doc.children ?? []); },
    get terminated() { return doc.terminated ?? null; },
    get execution() { return ctx.execution ?? null; },
    get context() { return ctx.context ??= {}; },
    set context(value) { ctx.context = value; },
    async status() { return json(doc.status ?? { state: 'idle', since: 0, reason: null }); },
    async user() {
      if (!doc.ownerId) return null;
      const profile = ctx.owner ?? {};
      const fields = ['username', 'role', 'roles', 'permissions', 'email', 'display_name', 'avatar_url'];
      return json({ id: doc.ownerId, ...Object.fromEntries(fields.filter(k => Object.hasOwn(profile, k)).map(k => [k, profile[k]])) });
    },
    async getValue(key) { return json(own(doc.values, key) ?? null); },
    async setValue(key, value) {
      if (typeof key !== 'string') throw new TypeError('Expected a string key');
      const values = { ...doc.values };
      if (value == null) delete values[key];
      else Object.defineProperty(values, key, { value: json(value), enumerable: true, configurable: true, writable: true });
      checkpoint(ctx, { values });
    },
    ...resourceMethods(ctx),
    decide: options => ctx.decide(options),
    async invokeTool(name, args) { active(); return ctx.invokeTool(name, args); },
    queueTool(name, args) { active(); ctx.queueTool(name, args); },
    async runAgent(agent) { active(); ctx.queueTool(agent, {}); },
    emit(event, data) {
      const frame = { type: 'event', eventType: event, data: json(data ?? null), timestamp: Date.now() };
      ctx.emit?.(frame);
    },
    async getParentThread() { return remoteState(ctx, doc.parentId); },
    async getChildThread(reference) {
      return doc.children?.some(c => c.reference === reference) ? remoteState(ctx, reference) : null;
    },
    async setStatus(status) {
      if (typeof status !== 'string' || !status.trim()) throw new Error('Expected non-empty status');
      await updateChildStatus(ctx, status);
    },
    notifyParent: content => notifyParent(ctx, content),
    async stopSession(options) {
      if (!ctx.execution) throw new Error('stopSession requires an active execution');
      await ctx.stopSession(options);
    },
    async terminate() {
      if (!doc.terminated) checkpoint(ctx, { terminated: micros(), queue: [], effects: [] });
      ctx.abort?.('terminated');
      await updateChildStatus(ctx, 'terminated');
    },
  };
  return state;
}
