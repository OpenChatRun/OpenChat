-- Slack (ADR-0039 step 2): a workspace's Slack connection, a channel per website, each conversation's thread, and Add to
-- Slack under way. New tables only, which the previous Worker never reads.
CREATE TABLE `slack_channels` (
	`workspace_id` text NOT NULL,
	`website_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`channel_name` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `website_id`),
	FOREIGN KEY (`workspace_id`,`website_id`) REFERENCES `websites`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `slack_connections` (
	`workspace_id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`team_name` text NOT NULL,
	`bot_user_id` text NOT NULL,
	`token_sealed` text NOT NULL,
	`key_version` integer NOT NULL,
	`connected_by_user_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `slack_oauth_states` (
	`state_hash` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`user_id` text NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `slack_oauth_states_expires_idx` ON `slack_oauth_states` (`expires_at`);--> statement-breakpoint
CREATE TABLE `slack_threads` (
	`workspace_id` text NOT NULL,
	`conversation_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`thread_ts` text,
	`posted_seq` integer DEFAULT 0 NOT NULL,
	`lease_until` integer,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `conversation_id`),
	FOREIGN KEY (`workspace_id`,`conversation_id`) REFERENCES `conversations`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade
);
