-- ADR-0050: accounts linked to the installation's identity provider. A new table, and a nullable column the previous Worker never reads.
CREATE TABLE `sso_identities` (
	`user_id` text PRIMARY KEY NOT NULL,
	`issuer` text NOT NULL,
	`subject` text NOT NULL,
	`refresh_token_enc` text,
	`key_version` integer,
	`check_due_at` integer,
	`check_id` text,
	`failing_since` integer,
	`lapsed_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sso_identities_subject_idx` ON `sso_identities` (`issuer`,`subject`);--> statement-breakpoint
CREATE INDEX `sso_identities_due_idx` ON `sso_identities` (`check_due_at`);--> statement-breakpoint
ALTER TABLE `auth_sessions` ADD `method` text;