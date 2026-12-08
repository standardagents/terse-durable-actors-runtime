import { randomUUID } from 'node:crypto';
import { thread } from '../src/client.mjs';

export { installedRuntime } from './installed.mjs';
export const adapterName = 'terse';

export default function createAdapter(connect = thread) {
  // The harness uses the same default principal across installed runs.
  const ownerId = 'sact-owner';
  return {
    name: adapterName,
    profiles: [],
    createThread({ packageId, agent }) {
      return connect(randomUUID()).create({ packageId, agent, ownerId });
    },
    sendMessage(id, input) {
      return connect(id).send(input);
    },
    async fetchThreadEndpoint(id, path, { method, body, auth }) {
      // Apply ordinary URL resolution, including a path addressing another thread.
      const url = new URL(path, 'http://sact.invalid/threads/' + encodeURIComponent(id) + '/');
      const route = /^\/threads\/([^/]+)\/(.*)$/.exec(url.pathname);
      if (url.origin !== 'http://sact.invalid' || !route) throw new Error('Endpoint is outside the thread URL prefix');
      const reply = await connect(decodeURIComponent(route[1])).endpoint({
        path: route[2] + url.search, method, url: url.href,
        body: body === undefined ? undefined : Buffer.from(JSON.stringify(body)).toString('base64'),
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        caller: auth === 'none' ? null : { id: ownerId },
      });
      return new Response(reply.body ? Buffer.from(reply.body, 'base64') : null, {
        status: reply.status, headers: reply.headers,
      });
    },
  };
}
