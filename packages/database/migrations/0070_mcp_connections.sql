-- ADR-0047: AI assistants' connections are kept with API keys. New nullable columns only, which the previous Worker never reads.
ALTER TABLE `api_keys` ADD `client_hash` text;--> statement-breakpoint
ALTER TABLE `api_keys` ADD `client_host` text;--> statement-breakpoint
ALTER TABLE `api_keys` ADD `access_expires_at` integer;--> statement-breakpoint
ALTER TABLE `api_keys` ADD `refresh_hash` text;--> statement-breakpoint
ALTER TABLE `api_keys` ADD `refresh_family_hash` text;--> statement-breakpoint
ALTER TABLE `api_keys` ADD `previous_refresh_hash` text;--> statement-breakpoint
ALTER TABLE `api_keys` ADD `previous_key_hash` text;--> statement-breakpoint
ALTER TABLE `api_keys` ADD `refreshed_at` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `api_keys_refresh_family_idx` ON `api_keys` (`refresh_family_hash`);--> statement-breakpoint
CREATE INDEX `api_keys_previous_hash_idx` ON `api_keys` (`previous_key_hash`);