-- Email forwarded from a support address (ADR-0030 step 2). New tables only, which the previous Worker never reads.
CREATE TABLE `email_message_ids` (
	`workspace_id` text NOT NULL,
	`conversation_id` text NOT NULL,
	`message_id_hash` text NOT NULL,
	`direction` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `conversation_id`, `message_id_hash`),
	FOREIGN KEY (`workspace_id`,`conversation_id`) REFERENCES `conversations`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "email_message_ids_direction_ck" CHECK("email_message_ids"."direction" IN ('in','out'))
);
--> statement-breakpoint
CREATE INDEX `email_message_ids_hash_idx` ON `email_message_ids` (`workspace_id`,`message_id_hash`);--> statement-breakpoint
CREATE TABLE `website_email_channels` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`website_id` text NOT NULL,
	`code` text NOT NULL,
	`support_address` text,
	`enabled` integer DEFAULT true NOT NULL,
	`last_received_at` integer,
	`gmail_confirm_url` text,
	`gmail_confirm_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`,`website_id`) REFERENCES `websites`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `website_email_channels_code_unique` ON `website_email_channels` (`code`);--> statement-breakpoint
CREATE UNIQUE INDEX `website_email_channels_tenant_uq` ON `website_email_channels` (`workspace_id`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `website_email_channels_website_uq` ON `website_email_channels` (`workspace_id`,`website_id`);