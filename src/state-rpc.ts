import { Buffer } from 'node:buffer';
import { inheritEnv } from './state-env';
import { receiveChildStatus, registerChildSession, forgetChildSession } from './state-children';
import { own, resourceMethods } from './state-storage';
import { encodedFile, fileChunks } from './state-files';
import { decide } from './provider';

const methods = new Set([
  'instanceEnv', 'stopSession', 'runAgent', 'getValue', 'setValue', 'getMessages', 'getMessage', 'injectMessage', 'queueMessage',
  'updateMessage', 'deleteMessage', 'env', 'envType', 'setEnv', 'notifyParent', 'setStatus',
  'status', 'terminate', 'user', 'emit', 'invokeTool', 'queueTool', 'scheduleEffect',
  'getScheduledEffects', 'removeScheduledEffect', 'statFile', 'readFile', 'writeFile',
  'mkdirFile', 'rmdirFile', 'readdirFile', 'unlinkFile', 'moveFile', 'renameFile',
  'grepFiles', 'findFiles', 'getFileStats', 'getFileThumbnail',
]);
const binaryReads = new Set(['readFile', 'getFileThumbnail']);

function metadata(state) {
  return { threadId: state.threadId, agentId: state.agentId, userId: state.userId, createdAt: state.createdAt,
    children: state.children, terminated: state.terminated, arguments: state.arguments };
}

// Called exclusively on the internal actor-to-actor channel. User code receives
// bound handles to a parent or a verified registry entry, never this dispatcher.
export async function callRemoteState(ctx, method, args = []) {
  if (!Array.isArray(args)) throw new Error('Expected state call arguments');
  switch (method) {
    case 'snapshot': return metadata(ctx.state);
    case 'fileContents': return encodedFile(ctx, args[0]);
    case 'parentSnapshot': {
      const parent = await ctx.state.getParentThread();
      return parent && metadata(parent);
    }
    case 'childStatus': return receiveChildStatus(ctx, args[0], args[1]);
    case 'inheritEnv': return inheritEnv(ctx, args[0], args[1], args[2]);
    case 'registerChildSession': return registerChildSession(ctx, args[0]);
    case 'forgetChildSession': return forgetChildSession(ctx, args[0]);
    case 'childResult': {
      if (ctx.doc.terminated) return { status: 'failed', result: 'Child terminated' };
      const session = own(ctx.doc.childSessions, args[0]);
      if (session?.phase === 'done') return { status: session.status, result: session.result };
      if (session?.phase === 'active' && ctx.doc.status?.reason === 'execution_lost') {
        return { status: 'failed', result: 'Child execution lost' };
      }
      return null;
    }
  }
  if (!methods.has(method)) throw new Error('Unknown remote state method: ' + method);
  if (method === 'writeFile') args = [args[0], Buffer.from(args[1], 'base64'), ...args.slice(2)];
  const result = await ctx.state[method](...args);
  if (binaryReads.has(method) && result != null) return Buffer.from(result).toString('base64');
  return result ?? null;
}

export async function remoteState(ctx, id, snapshot?) {
  if (!id) return null;
  const rpc = (method, args) => ctx.host.callThread(id, method, args);
  const meta = snapshot ?? await rpc('snapshot', []);
  if (!meta) return null;
  const namespace = ctx.registry.packageId?.(meta.agentId) ?? ctx.doc.packageId;
  const handle = { ...meta, execution: null, context: {}, ...resourceMethods(ctx, namespace) };
  for (const method of methods) {
    handle[method] = async (...args) => {
      if (method === 'writeFile') {
        const data = args[1];
        const bytes = ArrayBuffer.isView(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : Buffer.from(data);
        args[1] = bytes.toString('base64');
      }
      const result = await rpc(method, args);
      if (binaryReads.has(method) && result != null) return Uint8Array.from(Buffer.from(result, 'base64')).buffer;
      if (method === 'terminate') Object.assign(handle, await rpc('snapshot', []));
      return result;
    };
  }
  handle.readFileStream = async (path, options) => {
    const base64 = await rpc('fileContents', [path]);
    return base64 === null ? null : fileChunks(base64, options);
  };
  handle.decide = options => decide(handle, options);
  handle.getParentThread = async () => {
    const parent = await rpc('parentSnapshot', []);
    return parent && remoteState(ctx, parent.threadId, parent);
  };
  handle.getChildThread = async reference => {
    const fresh = await rpc('snapshot', []);
    Object.assign(handle, fresh);
    return fresh.children.some(e => e.reference === reference) ? remoteState(ctx, reference) : null;
  };
  return handle;
}
