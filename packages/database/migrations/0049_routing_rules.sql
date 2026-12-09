-- ADR-0031 step 2: routing rules. A new table only, which the previous Worker never reads.
CREATE TABLE `routing_rules` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`position` integer NOT NULL,
	`website_id` text,
	`channel` text,
	`language` text,
	`team_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workspace_id`,`team_id`) REFERENCES `teams`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workspace_id`,`website_id`) REFERENCES `websites`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "routing_rules_channel_ck" CHECK("routing_rules"."channel" IS NULL OR "routing_rules"."channel" IN ('web','whatsapp','messenger','instagram','email'))
);
--> statement-breakpoint
CREATE INDEX `routing_rules_order_idx` ON `routing_rules` (`workspace_id`,`position`);--> statement-breakpoint
CREATE INDEX `routing_rules_team_idx` ON `routing_rules` (`workspace_id`,`team_id`);--> statement-breakpoint
CREATE INDEX `routing_rules_website_idx` ON `routing_rules` (`workspace_id`,`website_id`);