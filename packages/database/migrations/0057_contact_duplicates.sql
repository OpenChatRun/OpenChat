-- Possible duplicates (ADR-0037 step 2): pairs a supervisor said are not one person, and an index on contacts' phone
-- numbers as compared. Both are new, so the previous Worker is unaffected. The index's expression is written by hand:
-- drizzle-kit splits it at its commas. Queries use the same expression, CONTACT_PHONE_KEY, so that SQLite uses it.
CREATE TABLE `contact_not_duplicates` (
	`workspace_id` text NOT NULL,
	`contact_id` text NOT NULL,
	`other_contact_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `contact_id`, `other_contact_id`),
	FOREIGN KEY (`workspace_id`,`contact_id`) REFERENCES `contacts`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workspace_id`,`other_contact_id`) REFERENCES `contacts`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "contact_not_duplicates_order_ck" CHECK("contact_not_duplicates"."contact_id" < "contact_not_duplicates"."other_contact_id")
);
--> statement-breakpoint
CREATE INDEX `contact_not_duplicates_other_idx` ON `contact_not_duplicates` (`workspace_id`,`other_contact_id`);--> statement-breakpoint
CREATE INDEX `contacts_phone_key_idx` ON `contacts` (`workspace_id`, replace(replace(replace(replace(replace(replace("phone", ' ', ''), '-', ''), '(', ''), ')', ''), '.', ''), '+', '')) WHERE "contacts"."phone" IS NOT NULL;
