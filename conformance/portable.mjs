// Diagnostic adapter for quick in-process feedback on ThreadService. Installed
// conformance runs use adapter.mjs and the real Terse actor transport.
import * as suite from '../../conformance/dist/index.js';
import * as unscoped from '../../conformance/fixtures/unscoped/dist/index.js';
import * as invalid from '../../conformance/fixtures/invalid/dist/index.js';
import { Registry } from '../src/registry.mjs';
import { ThreadService } from '../src/service.mjs';
import createAdapter from './adapter.mjs';

export default function portableAdapter() {
  const registry = new Registry([suite, unscoped, invalid].map(pkg => ({ pkg, source: 'npm' })));
  const services = new Map();
  const alarms = new Map();
  const checkpoints = new Map();
  let closed = false;
  function service(id) {
    if (services.has(id)) return services.get(id);
    const instance = new ThreadService({
      id, registry, doc: checkpoints.has(id) ? JSON.parse(checkpoints.get(id)) : null,
      checkpoint: doc => checkpoints.set(id, JSON.stringify(doc)),
      rpc: (target, operation, input) => service(target).request(operation, structuredClone(input)),
      setAlarm(time) {
        clearTimeout(alarms.get(id));
        alarms.delete(id);
        if (time == null || closed) return;
        alarms.set(id, setTimeout(() => {
          alarms.delete(id);
          // wake records any error on the document. The suite reads the normal
          // thread surface and observes the same failed or stalled execution.
          void instance.wake().catch(() => {});
        }, Math.min(0x7fffffff, Math.max(0, time - Date.now()))));
      },
    });
    services.set(id, instance);
    return instance;
  }
  const adapter = createAdapter(id => Object.fromEntries(['create', 'send', 'endpoint'].map(operation =>
    [operation, input => service(id).request(operation, structuredClone(input))])));
  return {
    ...adapter, name: 'terse-portable',
    close() {
      closed = true;
      for (const timer of alarms.values()) clearTimeout(timer);
      alarms.clear();
    },
  };
}
