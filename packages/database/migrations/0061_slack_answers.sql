CREATE TABLE `slack_events` (
	`event_id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `slack_events_created_idx` ON `slack_events` (`created_at`);--> statement-breakpoint
ALTER TABLE `slack_threads` ADD `events_at` integer;--> statement-breakpoint
ALTER TABLE `slack_threads` ADD `events_id` text;--> statement-breakpoint
CREATE INDEX `slack_threads_thread_idx` ON `slack_threads` (`channel_id`,`thread_ts`);--> statement-breakpoint
CREATE INDEX `slack_connections_team_idx` ON `slack_connections` (`team_id`);