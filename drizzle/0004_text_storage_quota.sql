CREATE TABLE `text_storage_usage` (
	`id` integer PRIMARY KEY NOT NULL,
	`used_bytes` integer NOT NULL,
	CONSTRAINT "text_storage_usage_singleton" CHECK("text_storage_usage"."id" = 1)
);
--> statement-breakpoint
INSERT INTO `text_storage_usage` (`id`, `used_bytes`)
SELECT 1, coalesce(sum(length(CAST(`content` AS BLOB))), 0) FROM `pastes`;
--> statement-breakpoint
CREATE TRIGGER `pastes_storage_insert` AFTER INSERT ON `pastes`
BEGIN
  UPDATE `text_storage_usage` SET `used_bytes` = `used_bytes` + length(CAST(NEW.`content` AS BLOB)) WHERE `id` = 1;
END;
--> statement-breakpoint
CREATE TRIGGER `pastes_storage_delete` AFTER DELETE ON `pastes`
BEGIN
  UPDATE `text_storage_usage` SET `used_bytes` = `used_bytes` - length(CAST(OLD.`content` AS BLOB)) WHERE `id` = 1;
END;
--> statement-breakpoint
CREATE TRIGGER `pastes_storage_update` AFTER UPDATE OF `content` ON `pastes`
BEGIN
  UPDATE `text_storage_usage` SET `used_bytes` = `used_bytes` + length(CAST(NEW.`content` AS BLOB)) - length(CAST(OLD.`content` AS BLOB)) WHERE `id` = 1;
END;
