import { sql } from 'drizzle-orm';
import { check, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const thread = sqliteTable('thread', {
  singleton: integer('singleton').primaryKey(),
  doc: text('doc').notNull(),
}, table => [check('thread_singleton', sql`${table.singleton} = 1`)]);
