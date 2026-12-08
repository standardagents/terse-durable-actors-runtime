import { checkpoint, own } from './state-storage';

const sideOf = (agent, side) => side === 'b' ? agent?.sideB : agent?.sideA;

export async function scopedVariables(ctx, agent, packageId) {
  const variables = new Map();
  const visited = new Set();
  const add = definition => {
    for (const variable of definition?.variables ?? []) {
      if (variable.scoped) variables.set(variable.name, variable);
    }
  };
  async function visitPrompt(name) {
    if (!name || visited.has(name)) return;
    visited.add(name);
    const prompt = await ctx.registry.get('prompts', name, packageId);
    add(prompt);
    for (const tool of prompt?.tools ?? []) {
      const key = typeof tool === 'string' ? tool : tool.name;
      add(await ctx.registry.get('tools', key, packageId));
      await visitPrompt(key);
    }
    if (Array.isArray(prompt?.prompt)) {
      for (const part of prompt.prompt) if (part.type === 'include') await visitPrompt(part.prompt);
    }
  }
  add(agent);
  for (const side of [agent?.sideA, agent?.sideB]) {
    await visitPrompt(side?.prompt);
    if (side?.handler) add(await ctx.registry.get('handlers', side.handler, packageId));
  }
  return variables;
}

export async function inheritEnv(ctx, name, value, type) {
  if (ctx.doc.terminated || (await scopedVariables(ctx, ctx.agent, ctx.doc.packageId)).has(name)) return;
  return ctx.state.setEnv(name, value, { type });
}

export function envMethods(ctx) {
  const instance = async name => typeof ctx.instanceEnv === 'function' ? ctx.instanceEnv(name) : own(ctx.instanceEnv, name);
  async function currentPrompt() {
    if (ctx.prompt) return ctx.prompt;
    const name = sideOf(ctx.agent, ctx.doc.side)?.prompt ?? ctx.agent?.sideA?.prompt;
    return name ? ctx.registry.get('prompts', name, ctx.doc.packageId) : null;
  }
  return {
    async env(name) {
      let value = own(ctx.doc.env, name) ?? own(ctx.agent?.env, name);
      if (value != null) return value;
      const prompt = await currentPrompt();
      value = own(prompt?.env, name) ?? own(ctx.toolConfig?.env, name) ?? own(ctx.userEnv, name) ?? await instance(name);
      if (value == null) throw new Error('Undefined environment variable: ' + name);
      return value;
    },
    instanceEnv: instance,
    async envType(name) {
      const stored = own(ctx.doc.envTypes, name);
      if (stored === 'text' || stored === 'secret') return stored;
      const prompt = await currentPrompt();
      const declarations = [...ctx.agent?.variables ?? [], ...prompt?.variables ?? []].filter(v => v.name === name);
      return declarations.length && declarations.every(v => v.type === 'text') ? 'text' : 'secret';
    },
    async setEnv(name, value, options: { type?: 'text' | 'secret' } = {}) {
      if (typeof name !== 'string' || !name || typeof value !== 'string') throw new TypeError('Expected environment name and string value');
      const type = options.type ?? own(ctx.doc.envTypes, name) ?? 'secret';
      if (type !== 'text' && type !== 'secret') throw new Error('Invalid environment classification');
      checkpoint(ctx, { env: { ...ctx.doc.env, [name]: value }, envTypes: { ...ctx.doc.envTypes, [name]: type } });
      for (const child of ctx.doc.children ?? []) {
        if (child.status !== 'terminated') await ctx.host.callThread(child.reference, 'inheritEnv', [name, value, type]);
      }
    },
  };
}
