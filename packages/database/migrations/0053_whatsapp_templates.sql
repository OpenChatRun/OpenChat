-- ADR-0034 step 1: a copy of each WhatsApp connection's message templates. A new table and a new nullable column, which
-- the previous Worker never reads.
CREATE TABLE `whatsapp_templates` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`meta_id` text NOT NULL,
	`name` text NOT NULL,
	`language` text NOT NULL,
	`category` text NOT NULL,
	`status` text NOT NULL,
	`parameter_format` text NOT NULL,
	`components_json` text NOT NULL,
	`synced_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`,`connection_id`) REFERENCES `whatsapp_connections`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `whatsapp_templates_tenant_uq` ON `whatsapp_templates` (`workspace_id`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `whatsapp_templates_name_uq` ON `whatsapp_templates` (`workspace_id`,`connection_id`,`name`,`language`);--> statement-breakpoint
ALTER TABLE `whatsapp_connections` ADD `templates_synced_at` integer;