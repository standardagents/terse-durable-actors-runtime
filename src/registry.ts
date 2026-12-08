const kinds = new Set(['agents', 'handlers', 'prompts', 'models', 'tools', 'hooks', 'effects', 'threadEndpoints']);

function signed(definition, signature) {
  // Keep package exports untouched, including when two installations share a loader.
  let copy;
  if (typeof definition === 'function') copy = Object.assign(definition.bind(undefined), definition);
  else if (Array.isArray(definition)) copy = [...definition];
  else if (definition && typeof definition === 'object') copy = { ...definition };
  else throw new TypeError('Packed definition loader returned an invalid definition');
  return Object.assign(copy, { __package: signature });
}

export class Registry {
  #packages = new Map();

  constructor(packages: readonly { pkg: object; source: string }[]) {
    for (const { pkg: exports, source } of packages) {
      const pkg = exports as Record<string, any>;
      const { packageId, version, packedAt, entryAgents } = pkg.__meta ?? {};
      if (!packageId || !Array.isArray(entryAgents)) throw new Error('Missing packed agent metadata');
      if (this.#packages.has(packageId)) throw new Error('Duplicate package ID: ' + packageId);
      for (const name of entryAgents) {
        if (!Object.hasOwn(pkg.agents ?? {}, name) || typeof pkg.agents[name] !== 'function') {
          throw new Error('Missing entry agent loader: ' + packageId + '/' + name);
        }
      }
      this.#packages.set(packageId, {
        pkg,
        entries: new Set(entryAgents),
        signature: Object.freeze({ packageId, version, source, packedAt }),
      });
    }
  }

  packageId(name) {
    if (typeof name !== 'string') return undefined;
    return /^(@[^/]+\/[^/]+|[^@/][^/]*)\/(?=.)/.exec(name)?.[1];
  }

  list() {
    const names = [];
    for (const [id, { entries }] of this.#packages) {
      for (const name of entries) names.push(id + '/' + name);
    }
    return names.sort();
  }

  names(kind, packageId) {
    if (!kinds.has(kind)) return [];
    const own = Object.keys(this.#packages.get(packageId)?.pkg[kind] ?? {});
    if (kind === 'agents') {
      for (const name of this.list()) {
        if (this.packageId(name) !== packageId) own.push(name);
      }
    }
    return own.sort();
  }

  async get(kind: string, name: string, packageId?: string) {
    if (!kinds.has(kind) || typeof name !== 'string') return undefined;
    // Endpoint keys are file paths and may contain slashes even when unqualified.
    const ownEndpoints = this.#packages.get(packageId)?.pkg.threadEndpoints;
    const qualifier = kind === 'threadEndpoints' && Object.hasOwn(ownEndpoints ?? {}, name)
      ? undefined : this.packageId(name);
    const target = this.#packages.get(qualifier ?? packageId);
    if (!target) return undefined;
    const key = qualifier ? name.slice(qualifier.length + 1) : name;
    if (qualifier && qualifier !== packageId && !(kind === 'agents' && target.entries.has(key))) return undefined;
    const loaders = target.pkg[kind];
    if (!loaders || !Object.hasOwn(loaders, key)) return undefined;
    return signed(await loaders[key](), target.signature);
  }
}
