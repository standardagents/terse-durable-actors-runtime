import type { Registry } from './registry';
import { Buffer } from 'node:buffer';
import { bindEngine, initialize, accept, drain } from './engine';
import { createState, callRemoteState, nextEffectAt, runDueEffects, spawnImmediate } from './state';
import { dispatch } from './endpoints';

export class ThreadService {
  running = false;
  creating: Promise<{ id: string; threadId: string }> | null = null;
  inbound: Promise<unknown> = Promise.resolve();
  drafts = new Map<string, { id: string; content: string }>();
  streamSeq = 0;
  streamEpoch = crypto.randomUUID();
  id: string;
  registry: Registry;
  doc: Record<string, any> | null;
  checkpoint: (doc: object) => void;
  setAlarm: (time: number | null) => void;
  rpc: (id: string, operation: string, input: unknown) => Promise<unknown>;
  instanceEnv?: Record<string, string>;
  emit?: (frame: Record<string, unknown>) => void;

  constructor(options: Pick<ThreadService, 'id' | 'registry' | 'checkpoint' | 'setAlarm' | 'rpc' | 'emit' | 'instanceEnv'> & { doc?: object | null }) {
    Object.assign(this, options);
    this.doc = options.doc ?? null;
  }

  publish(frame) {
    if (frame.type === 'message_chunk') {
      const draft = this.drafts.get(frame.message_id) ?? {
        id: frame.message_id, role: this.doc.side === 'a' ? 'assistant' : 'user',
        status: 'pending', silent: false, depth: frame.depth, content: '', created_at: Date.now() * 1000,
      };
      draft.content += frame.chunk;
      this.drafts.set(draft.id, draft);
    } else if (frame.type === 'message_data') {
      this.drafts.delete(frame.message_id);
    } else if (frame.type !== 'thread_status' && frame.type !== 'event') {
      return;
    }
    this.emit?.({ ...frame, streamEpoch: this.streamEpoch, streamSeq: ++this.streamSeq });
  }

  async context() {
    const doc = this.doc;
    const agent = await this.registry.get('agents', doc.agentId, doc.packageId);
    if (!agent) throw new Error('The thread’s installed agent is unavailable: ' + doc.agentId);
    const cross = (target, operation, input) => target === this.id
      ? this.request(operation, input) : this.rpc(target, operation, input);
    const ctx = {
      doc, registry: this.registry, agent, instanceEnv: this.instanceEnv ?? {},
      emit: frame => this.publish(frame),
      host: {
        createThread: async options => {
          const target = options.threadId ?? options.id ?? crypto.randomUUID();
          return cross(target, 'create', { ...options, ownerId: doc.ownerId, fromPackage: doc.packageId });
        },
        sendMessage: (target, input) => cross(target, 'send', input),
        callThread: (target, method, args) => cross(target, 'stateCall', { method, args }),
      },
      save: () => {
        // Arm the wake before storing new work. A crash between these writes
        // can cause a harmless extra wake, but cannot strand a committed item.
        const hasWork = this.running || doc.queue.length || nextEffectAt(ctx) != null;
        if (hasWork) this.schedule(ctx);
        this.checkpoint(doc);
        if (!hasWork) this.setAlarm(null);
      },
    };
    const schedule = () => this.schedule(ctx);
    const engine = bindEngine(Object.assign(ctx, { wake: schedule, scheduleAlarm: schedule }));
    return Object.assign(engine, {
      state: await createState(engine),
      dispatch: (request, path) => dispatch(engine, request, path),
    });
  }

  schedule(ctx) {
    const next = nextEffectAt(ctx);
    const work = this.doc.queue.length > 0;
    if (work || this.running) {
      // Keep a durable wake outstanding until the execution checkpoint completes.
      const wake = this.running ? Date.now() + 30_000 : Date.now();
      this.setAlarm(next == null ? wake : Math.min(wake, next));
    } else {
      this.setAlarm(next ?? null);
    }
  }

  async create(input) {
    const requested = input.agentId ?? input.agent;
    if (typeof requested !== 'string' || !requested) throw new Error('A packed agent name is required');
    const qualified = this.registry.packageId(requested) || !input.packageId ? requested : input.packageId + '/' + requested;
    const agent = await this.registry.get('agents', qualified, input.fromPackage);
    if (!agent) throw new Error('Unknown or private agent: ' + qualified);
    const packageId = agent.__package.packageId;
    const name = this.registry.packageId(qualified) ? qualified : packageId + '/' + qualified;
    if (this.doc && (this.doc.agentId !== name || this.doc.ownerId !== input.ownerId)) {
      throw new Error('Thread ID already in use');
    }
    if (!this.doc) {
      this.doc = { id: this.id, agentId: name, packageId, ownerId: input.ownerId,
        arguments: input.arguments ?? {}, messages: [], queue: [], side: 'a', createdAt: Date.now() * 1000 };
      for (const key of ['parentId','parentThreadId','parentCommunication','relationship','parentSide','reference','selfReference','name','description','env','envTypes','scopedEnv']) {
        if (Object.hasOwn(input, key)) this.doc[key] = input[key];
      }
    }
    if (!this.doc.ready) {
      const ctx = await this.context();
      await spawnImmediate(ctx);
      await initialize(ctx);
      this.doc.ready = true;
      ctx.save();
    }
    return { id: this.id, threadId: this.id };
  }

  async request(operation, input) {
    if (operation === 'entries') return this.registry.list();
    if (operation === 'create') {
      if (this.creating) await this.creating;
      this.creating = this.create(input);
      try { return await this.creating; } finally { this.creating = null; }
    }
    if (!this.doc && operation === 'endpoint') return this.endpoint(null, input);
    if (!this.doc) throw new Error('Unknown thread ' + this.id);
    // Serialize inbound acceptance so asynchronous hooks cannot reorder two sends.
    // Endpoint and child RPCs stay live while the single drain is awaiting I/O.
    if (operation === 'send') {
      const enqueue = this.inbound.then(async () => {
        const ctx = await this.context();
        if (input?.idempotent && typeof input.id === 'string') {
          const previous = this.doc.messages.find(row => row.id === input.id)
            ?? this.doc.queue.find(item => item.input?.id === input.id)?.input;
          if (previous) {
            if (previous.role !== input.role || previous.content !== input.content) throw Error('Message id conflict');
            const sent = input.attachments ?? [];
            const stored = previous.attachments ?? [];
            if (sent.length !== stored.length || sent.some((a,i) => typeof a?.data === 'string' &&
                (a.name !== stored[i]?.name || a.mimeType !== stored[i]?.mimeType ||
                 a.data !== (stored[i]?.data ?? this.doc.files?.[stored[i]?.path]?.data)))) throw Error('Message id conflict');
            return { threadId: this.id, messageId: input.id, status: 'queued' };
          }
        }
        const receipt = await accept(ctx, input);
        return { threadId: this.id, ...receipt };
      });
      this.inbound = enqueue.catch(() => {});
      return enqueue;
    }
    const ctx = await this.context();
    switch (operation) {
      case 'read': {
        const status = await ctx.state.status();
        return { threadId: this.id, agentId: this.doc.agentId, createdAt: this.doc.createdAt,
          messages: input.live ? [...this.doc.messages, ...this.drafts.values()] : this.doc.messages,
          streamEpoch: this.streamEpoch, streamSeq: this.streamSeq, pending: this.doc.queue.length, running: this.running, status,
          error: this.doc.lastWakeError ?? this.doc.lastError ?? null };
      }
      case 'stop':
        ctx.abort();
        return { stopped: true };
      case 'endpoint':
        return this.endpoint(ctx, input);
      case 'stateCall':
        return callRemoteState(ctx, input.method, input.args);
      default:
        throw new Error('Unknown thread operation: ' + operation);
    }
  }

  async endpoint(ctx, input) {
    const { path, method = 'GET', caller = null, headers = {}, body } = input;
    const url = new URL(input.url ?? 'https://runtime.invalid/threads/' + encodeURIComponent(this.id) + '/' + path);
    const req = new Request(url, { method, headers, body: body == null ? undefined : Buffer.from(body, 'base64') });
    const res = await dispatch({ ...ctx, auth: { caller, threadAccess: !!caller && caller.id === ctx?.doc.ownerId } }, req, path);
    return { status: res.status, headers: [...res.headers], body: Buffer.from(await res.arrayBuffer()).toString('base64') };
  }

  async wake() {
    if (!this.doc?.ready) return;
    if (this.running) {
      this.setAlarm(Date.now() + 30_000);
      return;
    }
    this.running = true;
    let ctx;
    try {
      ctx = await this.context();
      this.schedule(ctx);
      await runDueEffects(ctx);
      await drain(ctx);
      delete this.doc.lastWakeError;
    } catch (error) {
      this.doc.lastWakeError = String(error?.message ?? error);
      throw error;
    } finally {
      this.running = false;
      this.checkpoint(this.doc);
      if (ctx) this.schedule(ctx);
    }
  }
}
