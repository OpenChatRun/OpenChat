-- Which channel a Meta identity belongs to: Messenger, or the Instagram account linked to a Page (ADR-0028 step 2).
-- ADD COLUMN with a default, so the previous Worker's inserts get 'messenger', which is what they are.
ALTER TABLE `messenger_identities` ADD `channel` text DEFAULT 'messenger' NOT NULL;