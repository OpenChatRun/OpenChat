-- The addresses visitors answer reply emails at (ADR-0029 step 2). A new table only, which the previous Worker never reads.
CREATE TABLE `conversation_reply_addresses` (
	`token_hash` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`conversation_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`,`conversation_id`) REFERENCES `conversations`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `conversation_reply_addresses_conversation_idx` ON `conversation_reply_addresses` (`workspace_id`,`conversation_id`);