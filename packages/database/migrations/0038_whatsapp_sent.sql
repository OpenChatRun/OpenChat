-- What OpenChat sent to WhatsApp for each message, and Meta's status for it (ADR-0026 step 3). A new table that only
-- the new Worker reads or writes, so the previous Worker is unaffected.
CREATE TABLE `whatsapp_sent` (
	`wamid` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`message_id` text NOT NULL,
	`part` integer NOT NULL,
	`status` text DEFAULT 'sent' NOT NULL CONSTRAINT whatsapp_sent_status_ck CHECK (`status` IN ('sent', 'delivered', 'read', 'failed')),
	`error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`,`message_id`) REFERENCES `messages`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `whatsapp_sent_part_uq` ON `whatsapp_sent` (`workspace_id`,`message_id`,`part`);