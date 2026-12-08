import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import type { ActorDatabase } from 'terse-sdk/actor';
import { migrate } from 'terse-sdk/drizzle';
import { migrations, storeDocument } from '@standardagents/terse-durable-actors-runtime/runtime';

for (const legacy of [false, true]) {
  test(legacy ? 'adopt an existing encrypted checkpoint' : 'initialize a fresh thread database', () => {
    const sqlite = new Database(':memory:');
    try {
      const db = {
        exec(query, ...bindings) { return sqlite.query(query).all(...bindings); },
      } as ActorDatabase;
      const stored = storeDocument('old-thread', { env: { TOKEN: 'test' } }, Buffer.alloc(32, 1).toString('base64'));
      if (legacy) {
        db.exec('CREATE TABLE thread (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), doc TEXT NOT NULL)');
        db.exec('INSERT INTO thread VALUES (1, ?)', stored);
      }
      migrate(db, migrations);
      if (!legacy) db.exec('INSERT INTO thread VALUES (1, ?)', stored);
      migrate(db, migrations);
      expect(db.exec('SELECT doc FROM thread')).toEqual([{ doc: stored }]);
      expect(db.exec('SELECT COUNT(*) AS n FROM __drizzle_migrations')).toEqual([{ n: migrations.journal.entries.length }]);
      expect(() => db.exec('INSERT INTO thread VALUES (2, ?)', stored)).toThrow();
    } finally {
      sqlite.close();
    }
  });
}
