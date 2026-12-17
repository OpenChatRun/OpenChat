-- Reply addresses stop working after HOUSEKEEPING.replyAddressDays, and housekeeping deletes them by age. An index only,
-- which the previous Worker ignores.
CREATE INDEX `conversation_reply_addresses_created_idx` ON `conversation_reply_addresses` (`created_at`);