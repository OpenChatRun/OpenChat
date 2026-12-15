-- Telegram bots connected to websites, and their customers (ADR-0036). Both tables are new, so the previous Worker is
-- unaffected. routing_rules is rebuilt so that its CHECK takes 'telegram': nothing references routing_rules, so
-- dropping it cascades nowhere. foreign_keys stays on, as D1 requires; defer_foreign_keys holds the checks on the
-- team and the website to the end of the migration. The previous Worker writes only channels the new CHECK allows.
PRAGMA defer_foreign_keys = on;--> statement-breakpoint
CREATE TABLE `telegram_connections` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`website_id` text NOT NULL,
	`bot_id` text NOT NULL,
	`bot_username` text NOT NULL,
	`bot_name` text,
	`token_sealed` text NOT NULL,
	`secret_sealed` text NOT NULL,
	`key_version` integer NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`,`website_id`) REFERENCES `websites`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `telegram_connections_bot_id_unique` ON `telegram_connections` (`bot_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `telegram_connections_tenant_uq` ON `telegram_connections` (`workspace_id`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `telegram_connections_website_uq` ON `telegram_connections` (`workspace_id`,`website_id`);--> statement-breakpoint
CREATE TABLE `telegram_identities` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`contact_id` text NOT NULL,
	`bot_id` text NOT NULL,
	`user_id` text NOT NULL,
	`username` text,
	`blocked` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`,`contact_id`) REFERENCES `contacts`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `telegram_identities_contact_idx` ON `telegram_identities` (`workspace_id`,`contact_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `telegram_identities_tenant_uq` ON `telegram_identities` (`workspace_id`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `telegram_identities_user_uq` ON `telegram_identities` (`workspace_id`,`bot_id`,`user_id`);--> statement-breakpoint
CREATE TABLE `__new_routing_rules` (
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
	CONSTRAINT "routing_rules_channel_ck" CHECK("channel" IS NULL OR "channel" IN ('web','whatsapp','messenger','instagram','email','telegram'))
);
--> statement-breakpoint
INSERT INTO `__new_routing_rules`("id", "workspace_id", "position", "website_id", "channel", "language", "team_id", "created_at") SELECT "id", "workspace_id", "position", "website_id", "channel", "language", "team_id", "created_at" FROM `routing_rules`;--> statement-breakpoint
DROP TABLE `routing_rules`;--> statement-breakpoint
ALTER TABLE `__new_routing_rules` RENAME TO `routing_rules`;--> statement-breakpoint
CREATE INDEX `routing_rules_order_idx` ON `routing_rules` (`workspace_id`,`position`);--> statement-breakpoint
CREATE INDEX `routing_rules_team_idx` ON `routing_rules` (`workspace_id`,`team_id`);--> statement-breakpoint
CREATE INDEX `routing_rules_website_idx` ON `routing_rules` (`workspace_id`,`website_id`);