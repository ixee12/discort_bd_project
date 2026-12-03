USE discort_app;

SET @migration = IF(EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema=DATABASE() AND table_name='rooms' AND column_name='retention_seconds'
), 'DO 0', 'ALTER TABLE rooms ADD COLUMN retention_seconds INT UNSIGNED NOT NULL DEFAULT 0');
PREPARE retention_migration FROM @migration;
EXECUTE retention_migration;
DEALLOCATE PREPARE retention_migration;

SET @migration = IF(EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema=DATABASE() AND table_name='messages' AND column_name='expires_at'
), 'DO 0', 'ALTER TABLE messages ADD COLUMN expires_at DATETIME(3) NULL, ADD INDEX idx_messages_expiry (deleted_at, expires_at)');
PREPARE retention_migration FROM @migration;
EXECUTE retention_migration;
DEALLOCATE PREPARE retention_migration;

SET @migration = IF(EXISTS (
    SELECT 1 FROM information_schema.statistics
    WHERE table_schema=DATABASE() AND table_name='direct_messages' AND index_name='idx_direct_expiry'
), 'DO 0', 'ALTER TABLE direct_messages ADD INDEX idx_direct_expiry (deleted_at, created_at)');
PREPARE retention_migration FROM @migration;
EXECUTE retention_migration;
DEALLOCATE PREPARE retention_migration;
