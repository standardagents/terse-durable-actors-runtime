-- Adopt checkpoints created by runtime versions before the migration journal.
CREATE TABLE IF NOT EXISTS `thread` (
	`singleton` integer PRIMARY KEY NOT NULL,
	`doc` text NOT NULL,
	CONSTRAINT "thread_singleton" CHECK("thread"."singleton" = 1)
);
