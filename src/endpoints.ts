import { getEndpointAccess, isThreadEndpoint } from '@standardagents/spec';

const tables = new WeakMap();
const identityFields = ['id', 'username', 'role', 'roles', 'permissions', 'email', 'display_name', 'avatar_url'];

function errorResponse(status, code, message) {
  return Response.json({ error: { code, message } }, { status });
}

function route(key) {
  const suffix = /\.(get|post|put|patch|delete|head|options)$/i.exec(key);
  const parts = (suffix ? key.slice(0, -suffix[0].length) : key).split('/');
  if (parts.at(-1) === 'index') parts.pop();
  const segments = parts.map(part => {
    if (part === '[*]') return { type: 'catch', name: '*' };
    const param = /^\[([^\]]+)\]$/.exec(part);
    return param ? { type: 'param', name: param[1] } : { type: 'static', name: part };
  });
  // Compare specificity left-to-right. An exact end outranks an empty catch-all.
  const rank = { static: '3', param: '2', catch: '1' };
  return { key, method: suffix?.[1].toUpperCase() ?? 'GET', segments, rank: segments.map(s => rank[s.type]).join('') + '4' };
}

function routes(registry, packageId) {
  let packages = tables.get(registry);
  if (!packages) tables.set(registry, packages = new Map());
  if (!packages.has(packageId)) {
    const sorted = registry.names('threadEndpoints', packageId).map(route)
      .sort((a, b) => b.rank.localeCompare(a.rank));
    packages.set(packageId, sorted);
  }
  return packages.get(packageId);
}

function match(segments, parts) {
  const params = Object.create(null);
  for (const [i, { type, name }] of segments.entries()) {
    if (type === 'catch' && i === segments.length - 1) {
      params[name] = parts.slice(i).join('/');
      return params;
    }
    if (!parts[i]) return;
    if (type === 'param') params[name] = parts[i];
    else if (type !== 'static' || parts[i] !== name) return;
  }
  if (segments.length === parts.length) return params;
}

function authContext(auth) {
  const identity = auth?.caller;
  const caller = typeof identity?.id === 'string' && identity.id
    ? { ...Object.fromEntries(identityFields.filter(key => Object.hasOwn(identity, key)).map(key => [key, identity[key]])),
        id: identity.id, username: identity.username ?? identity.id, role: identity.role ?? 'user' }
    : null;
  return { caller, threadAccess: Boolean(caller && auth.threadAccess === true) };
}

export async function dispatch(ctx, request, path) {
  if (!ctx.doc) return errorResponse(404, 'thread_not_found', 'Thread not found');
  if (!ctx.doc.id) return errorResponse(400, 'missing_thread_id', 'Thread ID is required');

  const pathname = path.split(/[?#]/, 1)[0].replace(/\/$/, '');
  let parts;
  try {
    parts = pathname ? pathname.split('/').map(decodeURIComponent) : [];
  } catch {
    return errorResponse(400, 'invalid_path', 'Invalid percent encoding in endpoint path');
  }

  const { packageId } = ctx.doc;
  for (const candidate of routes(ctx.registry, packageId)) {
    if (candidate.method !== request.method) continue;
    const params = match(candidate.segments, parts);
    if (!params) continue;
    const endpoint = await ctx.registry.get('threadEndpoints', candidate.key, packageId);
    const auth = authContext(ctx.auth);
    if (getEndpointAccess(endpoint) !== 'public') {
      if (!auth.caller) return errorResponse(401, 'unauthenticated', 'Authentication required');
      if (!auth.threadAccess) return errorResponse(403, 'forbidden', 'Thread access denied');
    }
    if (isThreadEndpoint(endpoint)) {
      const state = ctx.state.execution === null ? ctx.state : Object.create(ctx.state, { execution: { value: null } });
      const response = await endpoint(request, state, params, auth);
      if (!(response instanceof Response)) throw new TypeError('Thread endpoint must return a Response');
      return response;
    }
    const result = await endpoint({ req: request, url: new URL(request.url), params, caller: auth.caller, env: {} });
    if (result instanceof Response) return result;
    if (result == null || typeof result === 'string' || result instanceof ReadableStream) return new Response(result);
    return Response.json(result);
  }
  return errorResponse(404, 'endpoint_not_found', 'Endpoint not found');
}
