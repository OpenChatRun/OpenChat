-- WhatsApp customers and the channel of a conversation (ADR-0026). The table is new, and the column is ADD COLUMN with
-- a default, so the previous Worker reads and writes conversations as before, all of them 'web'. The CHECK is written
-- here by hand, as in 0017 and 0030, because declaring it in the schema would make Drizzle rebuild the table.
CREATE TABLE `whatsapp_identities` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`contact_id` text NOT NULL,
	`phone_number_id` text NOT NULL,
	`user_id` text,
	`wa_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`,`contact_id`) REFERENCES `contacts`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "whatsapp_identities_key_ck" CHECK("whatsapp_identities"."user_id" IS NOT NULL OR "whatsapp_identities"."wa_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX `whatsapp_identities_contact_idx` ON `whatsapp_identities` (`workspace_id`,`contact_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `whatsapp_identities_tenant_uq` ON `whatsapp_identities` (`workspace_id`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `whatsapp_identities_user_uq` ON `whatsapp_identities` (`workspace_id`,`phone_number_id`,`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `whatsapp_identities_wa_uq` ON `whatsapp_identities` (`workspace_id`,`phone_number_id`,`wa_id`);--> statement-breakpoint
ALTER TABLE `conversations` ADD `channel` text DEFAULT 'web' NOT NULL CONSTRAINT `conversations_channel_ck` CHECK (`channel` IN ('web', 'whatsapp'));