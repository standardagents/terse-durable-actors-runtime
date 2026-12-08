// Durable fields contain plain JSON. Commit synchronously so an interleaved
// operation cannot see half of a multi-entry update (e.g. a directory move).
export function checkpoint(ctx, fields) {
  const prior = new Map(Object.keys(fields).map(key => [key, Object.getOwnPropertyDescriptor(ctx.doc, key)]));
  Object.assign(ctx.doc, fields);
  try {
    ctx.save();
  } catch (error) {
    for (const [key, descriptor] of prior) {
      if (descriptor) Object.defineProperty(ctx.doc, key, descriptor);
      else delete ctx.doc[key];
    }
    throw error;
  }
}

export const micros = () => Date.now() * 1000;
export const json = value => JSON.parse(JSON.stringify(value));
export const own = (object, key) => Object.hasOwn(object ?? {}, key) ? object[key] : undefined;

export function resourceMethods(ctx, targetPackage?: string) {
  const target = () => targetPackage ?? ctx.doc.packageId;
  // A parent/child handle cannot widen the caller's package namespace.
  function accessibleName(kind, name) {
    if (target() === ctx.doc.packageId) return name;
    if (kind !== 'agents') return undefined;
    const qualified = ctx.registry.packageId?.(name) ? name : target() + '/' + name;
    return ctx.registry.list?.().includes(qualified) ? qualified : undefined;
  }
  function names(kind) {
    return (ctx.registry.names?.(kind, target()) ?? []).filter(name => accessibleName(kind, name) !== undefined);
  }
  async function load(kind, name) {
    const visible = accessibleName(kind, name);
    const result = visible === undefined ? undefined : await ctx.registry.get(kind, visible, ctx.doc.packageId);
    if (result === undefined) throw new Error('Unknown ' + kind + ' definition: ' + name);
    return result;
  }
  return {
    loadAgent: name => load('agents', name),
    loadModel: name => load('models', name),
    loadPrompt: name => load('prompts', name),
    getAgentNames: () => names('agents'),
    getModelNames: () => names('models'),
    getPromptNames: () => names('prompts'),
  };
}
