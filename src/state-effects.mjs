import { checkpoint, json, micros } from './state-storage.mjs';

const dueTime = entry => Math.max(entry.effect.scheduledAt, entry.retryAt ?? 0);
const pending = ctx => ctx.doc.effects ?? [];
const running = new WeakMap();

export function nextEffectAt(ctx) {
  if (ctx.doc.terminated || !pending(ctx).length) return null;
  return Math.ceil(pending(ctx).reduce((next, entry) => Math.min(next, dueTime(entry)), Infinity) / 1000);
}

export function effectMethods(ctx) {
  return {
    async scheduleEffect(name, args = {}, delay = 0) {
      if (!Number.isFinite(delay) || delay < 0) throw new TypeError('Invalid effect delay');
      const packageId = ctx.doc.packageId;
      const definition = await ctx.registry.get('effects', name, packageId);
      if (!definition) throw new Error('Unknown effect: ' + name);
      const copied = json(args);
      if (definition[1]) await definition[1].parseAsync(copied);
      if (ctx.doc.terminated) throw new Error('Thread terminated');
      const createdAt = micros();
      const effect = { id: crypto.randomUUID(), name, args: copied, createdAt, scheduledAt: createdAt + Math.round(delay * 1000) };
      checkpoint(ctx, { effects: [...pending(ctx), { effect, packageId }] });
      return effect.id;
    },
    async getScheduledEffects(name) {
      return json(pending(ctx).map(entry => entry.effect).filter(effect => effect.id !== running.get(ctx.doc) && (name == null || effect.name === name)));
    },
    async removeScheduledEffect(id) {
      if (running.get(ctx.doc) === id) return false;
      const next = pending(ctx).filter(entry => entry.effect.id !== id);
      if (next.length === pending(ctx).length) return false;
      checkpoint(ctx, { effects: next });
      return true;
    },
  };
}

const active = new WeakSet();
export async function runDueEffects(ctx) {
  if (active.has(ctx.doc) || ctx.doc.terminated) return;
  active.add(ctx.doc);
  try {
    // One pass per alarm. An effect may enqueue another immediate effect.
    const at = micros();
    const due = pending(ctx).filter(entry => dueTime(entry) <= at).sort((a, b) => dueTime(a) - dueTime(b));
    for (const entry of due) {
      if (!pending(ctx).includes(entry) || ctx.doc.terminated) continue;
      try {
        const definition = await ctx.registry.get('effects', entry.effect.name, entry.packageId);
        if (!definition) throw new Error('Missing scheduled effect: ' + entry.effect.name);
        const [, schema, execute] = definition;
        const args = schema ? await schema.parseAsync(json(entry.effect.args)) : undefined;
        if (!pending(ctx).includes(entry)) continue;
        running.set(ctx.doc, entry.effect.id);
        const state = Object.create(ctx.state, { context: { value: {} }, execution: { value: null } });
        await execute(state, args);
      } catch {
        const attempts = (entry.attempts ?? 0) + 1;
        const retryAt = micros() + Math.min(300, 2 ** Math.min(attempts, 9)) * 1e6;
        checkpoint(ctx, { effects: pending(ctx).map(e => e === entry ? { ...e, attempts, retryAt } : e) });
        continue;
      } finally {
        running.delete(ctx.doc);
      }
      checkpoint(ctx, { effects: pending(ctx).filter(e => e !== entry) });
    }
  } finally {
    active.delete(ctx.doc);
  }
}
