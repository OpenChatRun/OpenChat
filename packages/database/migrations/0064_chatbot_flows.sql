CREATE TABLE `flow_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`conversation_id` text NOT NULL,
	`flow_id` text NOT NULL,
	`version_id` text NOT NULL,
	`start_key` text NOT NULL,
	`state` text NOT NULL,
	`step_id` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`waiting_seq` integer,
	`outcome` text,
	`due_at` integer,
	`started_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`ended_at` integer,
	FOREIGN KEY (`workspace_id`,`flow_id`) REFERENCES `flows`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workspace_id`,`conversation_id`) REFERENCES `conversations`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "flow_runs_state_ck" CHECK("flow_runs"."state" IN ('running','waiting','handed_over','ended','taken_over','timed_out','failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `flow_runs_active_uq` ON `flow_runs` (`workspace_id`,`conversation_id`) WHERE "flow_runs"."state" IN ('running','waiting');--> statement-breakpoint
CREATE INDEX `flow_runs_timeout_idx` ON `flow_runs` (`due_at`) WHERE "flow_runs"."state" IN ('running','waiting');--> statement-breakpoint
CREATE INDEX `flow_runs_flow_recent_idx` ON `flow_runs` (`workspace_id`,`flow_id`,`started_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `flow_runs_start_uq` ON `flow_runs` (`workspace_id`,`conversation_id`,`start_key`);--> statement-breakpoint
CREATE TABLE `flow_versions` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`flow_id` text NOT NULL,
	`steps_json` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`,`flow_id`) REFERENCES `flows`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `flow_versions_flow_idx` ON `flow_versions` (`workspace_id`,`flow_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `flow_versions_tenant_uq` ON `flow_versions` (`workspace_id`,`id`);--> statement-breakpoint
CREATE TABLE `flows` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`name` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`version_id` text NOT NULL,
	`edited_by_member_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `flows_tenant_uq` ON `flows` (`workspace_id`,`id`);