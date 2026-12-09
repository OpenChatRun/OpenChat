-- ADR-0031 step 3: automatic assignment. Columns with defaults only, which the previous Worker never reads.
ALTER TABLE `teams` ADD `auto_assign` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `teams` ADD `assign_limit` integer DEFAULT 10 NOT NULL;--> statement-breakpoint
ALTER TABLE `workspace_members` ADD `last_auto_assigned_at` integer;