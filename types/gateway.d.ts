import type { Server } from 'node:http';
import type { thread } from '@standardagents/terse-durable-actors-runtime';
export function createGateway(credentials: Record<string, string>, connect?: typeof thread): Server;
