import { relationships } from './state.mjs';

const transforms = new Map([
  ['after_system_message', 0], ['filter_messages', 0], ['prefilter_llm_history', 0],
  ['before_create_message', 0], ['before_update_message', 1],
  ['after_tool_call_success', 1], ['after_tool_call_failure', 1], ['before_store_tool_result', 1],
]);

const positions = new Set([...transforms.keys(), 'after_thread_created', 'after_subagent_created',
  'after_create_message', 'after_update_message', 'tool_call_started', 'tool_call_done']);

async function compose(ctx) {
  const before = [], after = [], base = [];
  for (const side of ['a', 'b']) {
    const backing = side === 'a' ? ctx.agent.sideA : ctx.agent.sideB;
    const direct = [...await relationships(ctx, side)];
    if (backing.prompt) {
      const prompt = await ctx.registry.get('prompts', backing.prompt, ctx.doc.packageId);
      for (const ref of prompt?.tools ?? []) {
        const name = typeof ref === 'string' ? ref : ref.name;
        const agent = await ctx.registry.get('agents', name, ctx.doc.packageId);
        if (agent?.exposeAsTool) direct.push({ agent: name, as: name.split('/').at(-1) });
      }
    }
    for (const rel of direct) {
      const child = await ctx.registry.get('agents', rel.agent, ctx.doc.packageId);
      if (!child) throw new Error('Unknown child agent ' + rel.agent);
      const signature = child.__package;
      const source = { kind: 'child', relationshipName: rel.as, agentName: child.name, package: signature };
      for (const requirement of child.parentHooks ?? []) {
        const def = await ctx.registry.get('hooks', requirement.hook, signature?.packageId ?? ctx.doc.packageId);
        if (!def || typeof def.execute !== 'function' || !positions.has(def.hook)) {
          throw new Error('Invalid required child hook ' + requirement.hook);
        }
        (requirement.stage === 'before_parent' ? before : after).push({ def, source });
      }
    }
  }
  const usePrompt = ctx.prompt?.hooks?.length > 0;
  const source = usePrompt ? { kind: 'prompt', promptName: ctx.prompt.name } : { kind: 'agent', agentName: ctx.agent.name };
  for (const id of (usePrompt ? ctx.prompt.hooks : ctx.agent.hooks) ?? []) {
    const def = await ctx.registry.get('hooks', id, ctx.doc.packageId);
    if (!def) throw new Error('Unknown hook ' + id);
    base.push({ def, source });
  }
  return [...before, ...base, ...after];
}

export async function runHook(ctx, name, ...args) {
  const index = transforms.get(name);
  for (const { def, source } of await compose(ctx)) {
    if (def.hook !== name) continue;
    try {
      const result = await def.execute(ctx.state, ...args, { source });
      if (index !== undefined && result != null) args[index] = result;
    } catch (error) {
      if (name === 'before_create_message' || name === 'before_update_message') throw error;
      ctx.doc.lastHookError = { hook: def.id, message: String(error?.message ?? error) };
      ctx.save();
    }
  }
  return args[index];
}
