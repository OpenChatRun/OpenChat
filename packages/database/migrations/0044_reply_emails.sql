-- Replies by email (ADR-0029 step 1). All additive, so the previous Worker goes on working: it sets neither
-- conversation column, and a reply it commits is simply not emailed.
ALTER TABLE `conversations` ADD `next_reply_email_at` integer;--> statement-breakpoint
ALTER TABLE `conversations` ADD `reply_emailed_seq` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `conversations_reply_email_idx` ON `conversations` (`next_reply_email_at`) WHERE "conversations"."next_reply_email_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE `workspaces` ADD `reply_email_enabled` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `workspaces` ADD `reply_email_wait_minutes` integer DEFAULT 5 NOT NULL;--> statement-breakpoint
CREATE INDEX `email_deliveries_recent_idx` ON `email_deliveries` (`workspace_id`,`created_at`);--> statement-breakpoint
-- What was said before this existed is not emailed: only replies from now on are.
UPDATE `conversations` SET `reply_emailed_seq` = `last_public_seq` WHERE `last_public_seq` > 0;