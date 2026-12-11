-- ADR-0033 step 1: API keys. A new table only, which the previous Worker never reads.
CREATE TABLE `api_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`member_id` text NOT NULL,
	`name` text NOT NULL,
	`prefix` text NOT NULL,
	`key_hash` text NOT NULL,
	`scope` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer,
	`last_used_at` integer,
	`revoked_at` integer,
	FOREIGN KEY (`workspace_id`,`member_id`) REFERENCES `workspace_members`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "api_keys_scope_ck" CHECK("api_keys"."scope" IN ('read','write'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `api_keys_hash_idx` ON `api_keys` (`key_hash`);--> statement-breakpoint
CREATE INDEX `api_keys_member_idx` ON `api_keys` (`workspace_id`,`member_id`);