USE discort_app;

CREATE TABLE IF NOT EXISTS platform_admins (
    user_id CHAR(36) NOT NULL,
    granted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS platform_bans (
    user_id CHAR(36) NOT NULL,
    banned_by CHAR(36) NOT NULL,
    reason VARCHAR(500) NOT NULL,
    banned_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at DATETIME NULL,
    revoked_at DATETIME NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
    PRIMARY KEY (user_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (banned_by) REFERENCES users(id) ON DELETE RESTRICT
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS platform_audit (
    id CHAR(36) NOT NULL,
    actor_id CHAR(36) NOT NULL,
    action ENUM('server_delete', 'account_ban', 'account_unban') NOT NULL,
    target_id CHAR(36) NOT NULL,
    target_name VARCHAR(100) NOT NULL,
    reason VARCHAR(500) NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    KEY idx_platform_audit_created (created_at, id),
    FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE RESTRICT
) ENGINE=InnoDB;
