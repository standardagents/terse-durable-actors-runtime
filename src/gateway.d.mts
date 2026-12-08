import type { Server } from 'node:http';
import type { thread } from './client.mjs';
export function createGateway(credentials: Record<string, string>, connect?: typeof thread): Server;
