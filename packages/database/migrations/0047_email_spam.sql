-- Spam for email to a support address, and contacts a member trusted (ADR-0030 step 3). New nullable columns and an index only,
-- so the Worker before this one runs unchanged.
ALTER TABLE `contacts` ADD `email_trusted_at` integer;--> statement-breakpoint
ALTER TABLE `conversations` ADD `spam_at` integer;--> statement-breakpoint
CREATE INDEX `conversations_spam_idx` ON `conversations` (`workspace_id`,"spam_at" DESC) WHERE "conversations"."spam_at" IS NOT NULL;