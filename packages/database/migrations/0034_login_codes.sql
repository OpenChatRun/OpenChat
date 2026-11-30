-- Sign-in codes sent by email (ADR-0025). A new table that only the new Worker reads or writes, so the previous Worker
-- is unaffected.
CREATE TABLE `login_codes` (
	`user_id` text PRIMARY KEY NOT NULL,
	`code_hash` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `login_codes_expiry_idx` ON `login_codes` (`expires_at`);