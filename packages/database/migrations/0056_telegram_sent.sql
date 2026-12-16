-- The parts of replies sent on Telegram (ADR-0036 step 2). A new table, so the previous Worker is unaffected.
CREATE TABLE `telegram_sent` (
	`telegram_id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`message_id` text NOT NULL,
	`part` integer NOT NULL,
	`status` text DEFAULT 'sent' NOT NULL,
	`error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`,`message_id`) REFERENCES `messages`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `telegram_sent_part_uq` ON `telegram_sent` (`workspace_id`,`message_id`,`part`);