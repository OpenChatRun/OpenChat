-- Facebook Pages connected to websites (ADR-0027). A new table that only the new Worker reads or writes, so the
-- previous Worker is unaffected.
CREATE TABLE `messenger_connections` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`website_id` text NOT NULL,
	`page_id` text NOT NULL,
	`page_name` text,
	`access_token_sealed` text NOT NULL,
	`app_secret_sealed` text NOT NULL,
	`verify_token_sealed` text NOT NULL,
	`key_version` integer NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`,`website_id`) REFERENCES `websites`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `messenger_connections_page_id_unique` ON `messenger_connections` (`page_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `messenger_connections_tenant_uq` ON `messenger_connections` (`workspace_id`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `messenger_connections_website_uq` ON `messenger_connections` (`workspace_id`,`website_id`);