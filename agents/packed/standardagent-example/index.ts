import { defineAgent, defineHandler, defineThreadEndpoint } from '@standardagents/spec';

export const __meta = {
  packageId: 'standardagent-example',
  version: '1.0.0',
  packedAt: 1796216400000,
  entryAgents: ['echo'],
};

export const agents = {
  echo: async () => defineAgent({
    name: 'echo',
    title: 'Echo',
    description: 'Repeats each message with its turn number.',
    sideA: { handler: 'counted_echo' },
    sideB: { human: true },
  }),
};

export const handlers = {
  counted_echo: async () => defineHandler({
    description: 'Count inbound messages in this thread and echo their text.',
    async execute(state, message) {
      const turn = ((await state.getValue<number>('turns')) ?? 0) + 1;
      await state.setValue('turns', turn);
      await state.injectMessage({ role: 'assistant', content: `[turn ${turn}] ${message.content ?? ''}` });
    },
  }),
};

export const prompts = {};
export const tools = {};
export const models = {};
export const hooks = {};

export const threadEndpoints = {
  'count.get': async () => defineThreadEndpoint(async (_request, state) => {
    return Response.json({ turns: (await state.getValue('turns')) ?? 0 });
  }),
};
