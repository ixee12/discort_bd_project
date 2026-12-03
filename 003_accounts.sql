USE discort_app;

CREATE TABLE IF NOT EXISTS account_tokens (
    user_id CHAR(36) NOT NULL,
    kind ENUM('verify', 'reset') NOT NULL,
    token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    expires_at DATETIME NOT NULL,
    PRIMARY KEY (user_id, kind),
    UNIQUE KEY uq_account_token_hash (token_hash),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;
