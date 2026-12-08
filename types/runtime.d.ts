export const migrations: import('terse-sdk/drizzle').DrizzleMigrations;

// Host interface used by a Terse actor entry point.
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export class Registry {
  constructor(packages: readonly { pkg: object; source: string }[]);
  list(): string[];
}

export function loadDocument(id: string, stored: string, key?: string): object;
export function storeDocument(id: string, doc: object, key?: string): string;

export class ThreadService {
  constructor(options: {
    id: string;
    registry: Registry;
    doc?: object | null;
    instanceEnv?: Record<string, string>;
    checkpoint(doc: object): void;
    setAlarm(time: number | null): void;
    rpc(target: string, operation: string, input: unknown): Promise<unknown>;
    emit?(event: { type: string; [key: string]: Json }): void;
  });
  request(operation: string, input: unknown): Promise<unknown>;
  wake(): Promise<void>;
}
