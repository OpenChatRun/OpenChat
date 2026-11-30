-- A phone app's one-time code after Google sign-in (ADR-0025). Expand only.
CREATE TABLE `google_app_codes` (
	`code_hash` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`challenge` text NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `google_app_codes_user_idx` ON `google_app_codes` (`user_id`);--> statement-breakpoint
CREATE INDEX `google_app_codes_expiry_idx` ON `google_app_codes` (`expires_at`);