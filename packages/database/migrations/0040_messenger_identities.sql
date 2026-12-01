-- Messenger customers, and a second column for a conversation's channel (ADR-0027). The table is new, and the column is
-- ADD COLUMN, nullable and without a CHECK, so the previous Worker reads and writes conversations as before.
CREATE TABLE `messenger_identities` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`contact_id` text NOT NULL,
	`page_id` text NOT NULL,
	`psid` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`,`contact_id`) REFERENCES `contacts`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `messenger_identities_contact_idx` ON `messenger_identities` (`workspace_id`,`contact_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `messenger_identities_tenant_uq` ON `messenger_identities` (`workspace_id`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `messenger_identities_psid_uq` ON `messenger_identities` (`workspace_id`,`page_id`,`psid`);--> statement-breakpoint
ALTER TABLE `conversations` ADD `channel_kind` text;