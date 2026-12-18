CREATE TABLE `response_target_events` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`conversation_id` text NOT NULL,
	`target_id` text NOT NULL,
	`target_name` text NOT NULL,
	`kind` text NOT NULL,
	`outcome` text NOT NULL,
	`started_at` integer NOT NULL,
	`due_at` integer NOT NULL,
	`ended_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`,`conversation_id`) REFERENCES `conversations`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "response_target_events_kind_ck" CHECK("response_target_events"."kind" IN ('first_reply','next_reply','resolution')),
	CONSTRAINT "response_target_events_outcome_ck" CHECK("response_target_events"."outcome" IN ('met','missed'))
);
--> statement-breakpoint
CREATE INDEX `response_target_events_conversation_idx` ON `response_target_events` (`workspace_id`,`conversation_id`);--> statement-breakpoint
CREATE INDEX `response_target_events_created_idx` ON `response_target_events` (`workspace_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `response_targets` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`name` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`position` integer NOT NULL,
	`conditions_json` text NOT NULL,
	`first_reply_minutes` integer,
	`next_reply_minutes` integer,
	`resolution_minutes` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `response_targets_order_idx` ON `response_targets` (`workspace_id`,`position`);--> statement-breakpoint
CREATE UNIQUE INDEX `response_targets_tenant_uq` ON `response_targets` (`workspace_id`,`id`);--> statement-breakpoint
ALTER TABLE `conversations` ADD `target_id` text;--> statement-breakpoint
ALTER TABLE `conversations` ADD `target_reply_kind` text;--> statement-breakpoint
ALTER TABLE `conversations` ADD `target_reply_started_at` integer;--> statement-breakpoint
ALTER TABLE `conversations` ADD `target_reply_due_at` integer;--> statement-breakpoint
ALTER TABLE `conversations` ADD `target_resolve_started_at` integer;--> statement-breakpoint
ALTER TABLE `conversations` ADD `target_resolve_paused_at` integer;--> statement-breakpoint
ALTER TABLE `conversations` ADD `target_resolve_paused_minutes` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `conversations` ADD `target_resolve_due_at` integer;--> statement-breakpoint
ALTER TABLE `conversations` ADD `target_resolved_at` integer;--> statement-breakpoint
ALTER TABLE `conversations` ADD `target_due_at` integer;--> statement-breakpoint
ALTER TABLE `conversations` ADD `next_target_at` integer;--> statement-breakpoint
CREATE INDEX `conversations_target_due_idx` ON `conversations` (`workspace_id`,`status`,`target_due_at`,`id`) WHERE "conversations"."target_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `conversations_next_target_idx` ON `conversations` (`next_target_at`) WHERE "conversations"."next_target_at" IS NOT NULL;