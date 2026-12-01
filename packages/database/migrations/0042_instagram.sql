-- Instagram direct messages on a Messenger connection (ADR-0028). Columns added nullable or with a default, so the
-- previous Worker reads and writes connections as before.
ALTER TABLE `messenger_connections` ADD `instagram_account_id` text;--> statement-breakpoint
ALTER TABLE `messenger_connections` ADD `instagram_username` text;--> statement-breakpoint
ALTER TABLE `messenger_connections` ADD `instagram_enabled` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `messenger_connections_instagram_account_id_unique` ON `messenger_connections` (`instagram_account_id`);