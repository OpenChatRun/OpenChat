-- What OpenChat sent to Messenger for each message, and Meta's status for it (ADR-0027 step 3). A new table that only
-- the new Worker reads or writes, so the previous Worker is unaffected.
CREATE TABLE `messenger_sent` (
	`mid` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`message_id` text NOT NULL,
	`part` integer NOT NULL,
	`status` text DEFAULT 'sent' NOT NULL CONSTRAINT messenger_sent_status_ck CHECK (`status` IN ('sent', 'delivered', 'read', 'failed')),
	`error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`,`message_id`) REFERENCES `messages`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `messenger_sent_part_uq` ON `messenger_sent` (`workspace_id`,`message_id`,`part`);