ALTER TABLE `automation_rules` ADD `position` integer;--> statement-breakpoint
ALTER TABLE `automation_rules` ADD `edited_by_member_id` text;--> statement-breakpoint
CREATE INDEX `automation_runs_rule_recent_idx` ON `automation_runs` (`workspace_id`,`rule_id`,`created_at`);