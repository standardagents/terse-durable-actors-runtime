import { createActorStub } from 'terse-sdk/actors';

const operations = ['create', 'send', 'read', 'stop', 'endpoint', 'stateCall', 'entries'];

// This client runs on a trusted backend with the project's Terse credential.
export function thread(id) {
  const actor = createActorStub('StandardThread', id, [{ name: 'request', result: 'value' }]);
  return Object.fromEntries(operations.map(operation => [operation, async (input = {}) => {
    const reply = await actor.request(operation, JSON.stringify(input));
    return JSON.parse(reply);
  }]));
}
