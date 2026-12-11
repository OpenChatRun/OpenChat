-- ADR-0033 step 2: webhooks. New tables only, which the previous Worker never reads.
CREATE TABLE `webhook_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`endpoint_id` text NOT NULL,
	`event_id` text NOT NULL,
	`event_type` text NOT NULL,
	`aggregate_id` text,
	`attempt` integer NOT NULL,
	`status_code` integer,
	`error` text,
	`duration_ms` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`,`endpoint_id`) REFERENCES `webhook_endpoints`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `webhook_attempts_endpoint_idx` ON `webhook_attempts` (`workspace_id`,`endpoint_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `webhook_endpoints` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`url` text NOT NULL,
	`events_json` text NOT NULL,
	`website_ids_json` text,
	`include_notes` integer DEFAULT 0 NOT NULL,
	`secret_ciphertext` text NOT NULL,
	`secret_key_version` integer NOT NULL,
	`previous_secret_ciphertext` text,
	`previous_secret_key_version` integer,
	`previous_secret_until` integer,
	`enabled` integer DEFAULT 1 NOT NULL,
	`disabled_at` integer,
	`failing_since` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "webhook_endpoints_notes_ck" CHECK("webhook_endpoints"."include_notes" IN (0, 1)),
	CONSTRAINT "webhook_endpoints_enabled_ck" CHECK("webhook_endpoints"."enabled" IN (0, 1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `webhook_endpoints_tenant_uq` ON `webhook_endpoints` (`workspace_id`,`id`);