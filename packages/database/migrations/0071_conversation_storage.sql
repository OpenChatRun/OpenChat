-- ADR-0049: what of a conversation's messages has moved to files in R2. A new table, which the previous Worker never reads.
CREATE TABLE `conversation_storage` (
	`workspace_id` text NOT NULL,
	`conversation_id` text NOT NULL,
	`through_seq` integer NOT NULL,
	`parts_json` text DEFAULT '[]' NOT NULL,
	`messages` integer DEFAULT 0 NOT NULL,
	`public_messages` integer DEFAULT 0 NOT NULL,
	`last_message_json` text,
	`opening` text,
	`first_reply_at` integer,
	`assistant` integer DEFAULT 0 NOT NULL,
	`greeting_id` text,
	`member_replies_json` text DEFAULT '{}' NOT NULL,
	`stored_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `conversation_id`),
	FOREIGN KEY (`workspace_id`,`conversation_id`) REFERENCES `conversations`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade
);
