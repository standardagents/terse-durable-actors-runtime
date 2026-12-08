import type { Message, QueueMessageInput, ThreadStatus } from '@standardagents/spec';

export interface ThreadSnapshot {
  threadId: string;
  agentId: string;
  createdAt: number;
  messages: Message[];
  pending: number;
  running: boolean;
  status: ThreadStatus;
  error: unknown;
  streamEpoch: string;
  streamSeq: number;
}

export interface ThreadClient {
  entries(): Promise<string[]>;
  create(input: {
    agent: string;
    ownerId: string;
    packageId?: string;
    arguments?: Record<string, unknown>;
    env?: Record<string, string>;
    envTypes?: Record<string, 'text' | 'secret'>;
  }): Promise<{id: string; threadId: string}>;
  send(input: string | (Omit<QueueMessageInput, 'role'> & {
    role?: QueueMessageInput['role']; id?: string; idempotent?: boolean;
  })): Promise<{threadId: string; messageId: string; status: 'queued'}>;
  read(options?: {live?: boolean}): Promise<ThreadSnapshot>;
  stop(): Promise<{stopped: boolean}>;
  stateCall(input: {method: string; args: unknown[]}): Promise<unknown>;
  endpoint(input: {
    path: string; url?: string; method?: string; headers?: Record<string, string>;
    body?: string | null; caller?: {id: string} | null;
  }): Promise<{status: number; headers: [string, string][]; body: string}>;
}

export function thread(id: string): ThreadClient;
