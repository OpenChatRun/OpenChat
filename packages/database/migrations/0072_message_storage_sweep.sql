-- ADR-0049 step 2: the setting, and how far the storage sweep has looked in each conversation. New columns with
-- defaults and one index, which the previous Worker never reads. The index is built over closed conversations.
ALTER TABLE `conversations` ADD `stored_seq` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `conversations_storage_idx` ON `conversations` (`workspace_id`,`last_message_at`) WHERE "conversations"."last_message_seq" > "conversations"."stored_seq" AND "conversations"."status" IN ('resolved', 'archived');--> statement-breakpoint
ALTER TABLE `workspaces` ADD `storage_days` integer;