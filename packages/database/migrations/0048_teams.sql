-- ADR-0031 step 1: teams and a conversation's team. New tables and ADD COLUMN only: the previous Worker never reads them.
CREATE TABLE `team_members` (
	`workspace_id` text NOT NULL,
	`team_id` text NOT NULL,
	`member_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `team_id`, `member_id`),
	FOREIGN KEY (`workspace_id`,`team_id`) REFERENCES `teams`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workspace_id`,`member_id`) REFERENCES `workspace_members`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `team_members_member_idx` ON `team_members` (`workspace_id`,`member_id`);--> statement-breakpoint
CREATE TABLE `teams` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`name` text COLLATE NOCASE NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `teams_tenant_uq` ON `teams` (`workspace_id`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `teams_name_uq` ON `teams` (`workspace_id`,`name`);--> statement-breakpoint
ALTER TABLE `conversations` ADD `team_id` text;--> statement-breakpoint
CREATE INDEX `conversations_team_idx` ON `conversations` (`workspace_id`,`team_id`,`status`,"last_message_at" DESC,"id" DESC) WHERE "conversations"."team_id" IS NOT NULL;