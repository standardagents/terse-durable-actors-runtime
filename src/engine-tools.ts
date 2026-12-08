import { z } from 'zod';
import { relationships, runSubagentTool } from './state';

const lifecycleNames = ['subagents', 'subagent_create', 'subagent_message'];

function lifecycle(name, relations, side, fromCode = false) {
  const agent = z.enum(relations.map(r => r.as));
  const args = {
    subagents: z.object({}),
    subagent_create: z.object({ agent, name: z.string().trim().min(1), arguments: z.record(z.string(), z.unknown()).optional(), description: z.string().optional() }).passthrough(),
    subagent_message: z.object({ agent: agent.nullish(), reference: z.string(), message: z.string(), attachments: z.array(z.string()).optional() }).passthrough(),
  };
  const descriptions = {
    subagents: 'List child instances and relationships.',
    subagent_create: 'Call subagents to check for an existing instance before creating a child.',
    subagent_message: 'Send a message to a child instance by reference.',
  };
  return { name, kind: 'lifecycle', def: { args: args[name], description: descriptions[name] }, side, fromCode };
}

export async function lookupTool(ctx, name, config = {}, fromCode = false) {
  if (lifecycleNames.includes(name)) {
    const rels = await relationships(ctx, ctx.doc.side, { includeHidden: fromCode });
    return rels.length ? lifecycle(name, rels, ctx.doc.side, fromCode) : undefined;
  }
  const p = ctx.doc.packageId;
  const tool = await ctx.registry.get('tools', name, p);
  if (tool) return { name, kind: 'function', def: tool, config };
  const prompt = await ctx.registry.get('prompts', name, p);
  if (prompt) return { name, kind: 'prompt', def: prompt, config };
  const agent = await ctx.registry.get('agents', name, p);
  if (agent?.exposeAsTool && (agent.sideA.human || agent.sideB.human)) {
    const target = agent.sideA.human ? agent.sideB : agent.sideA;
    const root = await ctx.registry.get('prompts', target.prompt, agent.__package?.packageId ?? p);
    return { name, kind: 'handoff', def: agent, config, schema: root?.requiredSchema };
  }
}

export async function promptTools(ctx, provider, model) {
  const tools = new Map();
  const embedded = await provider.getTools?.(model.model);
  for (const ref of ctx.prompt.tools ?? []) {
    const config = typeof ref === 'string' ? { name: ref } : ref;
    let entry = await lookupTool(ctx, config.name, config);
    if (!entry && Object.hasOwn(embedded ?? {}, config.name)) entry = { name: config.name, kind: 'function', def: embedded[config.name], config };
    if (entry) tools.set(config.name, entry);
  }
  for (const name of model.providerTools ?? []) {
    if (!tools.has(name) && Object.hasOwn(embedded ?? {}, name)) {
      tools.set(name, { name, kind: 'function', def: embedded[name], config: {} });
    }
  }
  const rels = await relationships(ctx, ctx.doc.side, { includeHidden: false });
  if (rels.length) {
    const fields = {}, descriptions = [];
    for (const rel of rels) {
      const agent = await ctx.registry.get('agents', rel.agent, ctx.doc.packageId);
      const prompt = agent?.sideA.prompt && await ctx.registry.get('prompts', agent.sideA.prompt, agent.__package?.packageId ?? ctx.doc.packageId);
      const schema = prompt?.requiredSchema;
      if (schema) Object.assign(fields, z.toJSONSchema(schema, { io: 'input' }).properties);
      descriptions.push(rel.as + ' — ' + (rel.description ?? agent?.toolDescription ?? ''));
    }
    for (const name of lifecycleNames) {
      const entry = lifecycle(name, rels, ctx.doc.side);
      if (name === 'subagent_create') {
        Object.assign(entry, { fields });
        entry.def.description += '\n' + descriptions.join('\n');
      }
      tools.set(name, entry);
    }
  }
  return tools;
}

function schema(entry) {
  const value = entry.schema ?? entry.def.args ?? entry.def.requiredSchema;
  return value && !value.safeParse ? z.object(value) : value;
}

export function providerTools(tools) {
  return [...tools.values()].map(entry => {
    const raw = schema(entry);
    const parameters: z.core.JSONSchema.BaseSchema = raw ? z.toJSONSchema(raw, { io: 'input', unrepresentable: 'any' }) : { type: 'object', properties: {} };
    const args = parameters.properties?.arguments;
    if (entry.fields && args && typeof args === 'object') args.properties = entry.fields;
    return { type: 'function', function: { name: entry.name, description: entry.def.toolDescription ?? entry.def.description ?? '',
      parameters },
      ...(entry.def.executionMode && { executionMode: entry.def.executionMode, executionProvider: entry.def.executionProvider }) };
  });
}

export async function requireVariables(ctx, definition) {
  for (const variable of definition.variables ?? []) {
    if (variable.required && await ctx.state.env(variable.name) == null) {
      throw new Error('Missing required variable ' + variable.name);
    }
  }
}

export async function executeEntry(ctx, entry, args, parent) {
  const parsed = await schema(entry)?.parseAsync(args) ?? args;
  switch (entry.kind) {
    case 'lifecycle': return runSubagentTool(ctx, entry.name, parsed, entry.side, { includeHidden: entry.fromCode });
    case 'prompt': return ctx.runSubprompt(entry, parsed, parent);
    case 'handoff': {
      if (!!entry.def.sideA.human !== !!ctx.agent.sideA.human || !!entry.def.sideB.human !== !!ctx.agent.sideB.human) {
        throw new Error('Handoff requires a matching human side');
      }
      ctx.handoff = { entry, args: parsed };
      return { status: 'success', result: 'Handed off to ' + entry.name };
    }
    default: {
      const previous = { toolConfig: ctx.toolConfig, callerTool: ctx.callerTool };
      ctx.toolConfig = entry.config;
      ctx.callerTool = entry.def;
      try {
        await requireVariables(ctx, entry.def);
        const result = await entry.def.execute(ctx.state, parsed, entry.config?.options);
        if (!result || !['success', 'error'].includes(result.status)) throw new Error('Invalid tool result');
        return result;
      } finally { Object.assign(ctx, previous); }
    }
  }
}
