import { createActorStub } from 'terse-sdk/actors';

import type { ThreadClient } from '../types/client';
export type { ThreadClient, ThreadSnapshot } from '../types/client';

// This client runs on a trusted backend with the project's Terse credential.
export function thread(id: string): ThreadClient {
  const actor = createActorStub<{ request(operation: string, input: string): Promise<string> }>('StandardThread', id, [{ name: 'request', result: 'value' }]);
  async function request(operation: keyof ThreadClient, input: unknown = {}) {
    return JSON.parse(await actor.request(operation, JSON.stringify(input)));
  }
  return {
    create: input => request('create', input),
    send: input => request('send', input),
    read: input => request('read', input),
    stop: () => request('stop'),
    endpoint: input => request('endpoint', input),
    stateCall: input => request('stateCall', input),
    entries: () => request('entries'),
  };
}
