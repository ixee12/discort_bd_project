-- ============================================================================
-- DISCORT — учебная база данных аналога Discord
-- MySQL 8.0.16+ / MySQL Workbench
-- 13 таблиц. Нет room_reads, room_members, notifications,
-- subscription_plans, servermemberroles.
--
-- База discort_app создаётся отдельно: старая discort не затрагивается.
-- Выполняйте один раз в новой (пустой) базе. Скрипт НЕ удаляет таблицы.
-- Идентификаторы CHAR(36): UUID; при вставке новых объектов используйте UUID().
-- Для приложения выделите отдельного SQL-пользователя с минимальными правами.
-- ============================================================================

CREATE DATABASE IF NOT EXISTS discort_app
    CHARACTER SET utf8mb4
    COLLATE utf8mb4_unicode_ci;
USE discort_app;

-- 1. Пользователи
CREATE TABLE users (
    id              CHAR(36) NOT NULL,
    username        VARCHAR(32) NOT NULL,
    display_name    VARCHAR(64) NOT NULL,
    email           VARCHAR(255) NOT NULL,
    password_hash   VARCHAR(255) NOT NULL,
    avatar_url      VARCHAR(512) NULL,       -- своя аватарка
    banner_url      VARCHAR(512) NULL,       -- баннер профиля
    bio             VARCHAR(500) NULL,
    status          ENUM('online', 'idle', 'dnd', 'offline') NOT NULL DEFAULT 'offline',
    email_verified  BOOLEAN NOT NULL DEFAULT FALSE,
    created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    last_seen_at    DATETIME NULL,
    deleted_at      DATETIME NULL,           -- мягкое удаление аккаунта
    PRIMARY KEY (id),
    UNIQUE KEY uq_users_username (username),
    UNIQUE KEY uq_users_email (email)
) ENGINE=InnoDB;

-- 2. Глобальные системные роли: создаются только при установке.
-- Чем больше priority, тем выше роль; имена и состав ролей неизменяемы.
CREATE TABLE roles (
    id                  TINYINT UNSIGNED NOT NULL,
    code                VARCHAR(20) NOT NULL,
    name                VARCHAR(40) NOT NULL,
    color               CHAR(7) NOT NULL,
    priority            INT UNSIGNED NOT NULL,
    can_manage_server   BOOLEAN NOT NULL DEFAULT FALSE,
    can_manage_channels BOOLEAN NOT NULL DEFAULT FALSE,
    can_moderate        BOOLEAN NOT NULL DEFAULT FALSE,
    can_invite          BOOLEAN NOT NULL DEFAULT FALSE,
    can_send_messages   BOOLEAN NOT NULL DEFAULT TRUE,
    PRIMARY KEY (id),
    UNIQUE KEY uq_roles_code (code),
    UNIQUE KEY uq_roles_priority (priority)
) ENGINE=InnoDB;

INSERT INTO roles
    (id, code, name, color, priority, can_manage_server, can_manage_channels,
     can_moderate, can_invite, can_send_messages)
VALUES
    (1, 'OWNER',     'Владелец',       '#EAB308', 100, TRUE, TRUE, TRUE, TRUE, TRUE),
    (2, 'ADMIN',     'Администратор',  '#EF4444',  80, TRUE, TRUE, TRUE, TRUE, TRUE),
    (3, 'MODERATOR', 'Модератор',      '#3B82F6',  50, FALSE, FALSE, TRUE, TRUE, TRUE),
    (4, 'MEMBER',    'Участник',       '#94A3B8',  10, FALSE, FALSE, FALSE, TRUE, TRUE);

-- 3. Серверы
CREATE TABLE servers (
    id              CHAR(36) NOT NULL,
    owner_id        CHAR(36) NOT NULL,
    name            VARCHAR(100) NOT NULL,
    description     VARCHAR(1000) NULL,
    icon_url        VARCHAR(512) NULL,       -- иконка сервера
    banner_url      VARCHAR(512) NULL,
    visibility      ENUM('private', 'public') NOT NULL DEFAULT 'private',
    member_limit    INT UNSIGNED NOT NULL DEFAULT 5000,
    created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_servers_owner (owner_id),
    CONSTRAINT fk_servers_owner FOREIGN KEY (owner_id) REFERENCES users (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT chk_servers_member_limit CHECK (member_limit > 0)
) ENGINE=InnoDB;

-- 4. Участники сервера (ОДНА системная роль на пользователя внутри сервера).
-- Составной PK одновременно запрещает повторное вступление в тот же сервер.
CREATE TABLE server_members (
    server_id          CHAR(36) NOT NULL,
    user_id            CHAR(36) NOT NULL,
    role_id            TINYINT UNSIGNED NOT NULL DEFAULT 4,
    nickname           VARCHAR(64) NULL,
    is_muted           BOOLEAN NOT NULL DEFAULT FALSE,
    muted_until        DATETIME NULL,
    notification_level ENUM('all', 'mentions', 'none') NOT NULL DEFAULT 'all',
    joined_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_active_at     DATETIME NULL,
    PRIMARY KEY (server_id, user_id),
    KEY idx_server_members_user (user_id),
    KEY idx_server_members_role (server_id, role_id),
    CONSTRAINT fk_members_server FOREIGN KEY (server_id) REFERENCES servers (id)
        ON DELETE CASCADE ON UPDATE RESTRICT,
    CONSTRAINT fk_members_user FOREIGN KEY (user_id) REFERENCES users (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT fk_members_role FOREIGN KEY (role_id) REFERENCES roles (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB;

-- 5. Баны пользователей на серверах.
-- Одна запись на пару (сервер, пользователь): активный, истёкший или снятый бан.
-- expires_at IS NULL = бессрочный бан; revoked_at IS NOT NULL = бан снят досрочно.
-- Для повторного бана обновляйте существующую запись, сбрасывая revoked_at.
CREATE TABLE server_bans (
    server_id     CHAR(36) NOT NULL,
    user_id       CHAR(36) NOT NULL,         -- кого забанили
    banned_by     CHAR(36) NOT NULL,         -- кто выдал бан
    reason        VARCHAR(500) NULL,
    banned_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at    DATETIME NULL,            -- NULL = навсегда
    revoked_at    DATETIME NULL,            -- когда сняли бан
    revoked_by    CHAR(36) NULL,            -- кто снял бан
    PRIMARY KEY (server_id, user_id),
    KEY idx_server_bans_user (user_id),
    KEY idx_server_bans_moderator (banned_by),
    KEY idx_server_bans_revoker (revoked_by),
    CONSTRAINT fk_server_bans_server FOREIGN KEY (server_id) REFERENCES servers (id)
        ON DELETE CASCADE ON UPDATE RESTRICT,
    CONSTRAINT fk_server_bans_user FOREIGN KEY (user_id) REFERENCES users (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT fk_server_bans_moderator FOREIGN KEY (banned_by) REFERENCES users (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT fk_server_bans_revoker FOREIGN KEY (revoked_by) REFERENCES users (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT chk_bans_period CHECK (expires_at IS NULL OR expires_at > banned_at),
    CONSTRAINT chk_bans_revocation_time CHECK (revoked_at IS NULL OR revoked_at >= banned_at),
    CONSTRAINT chk_bans_revoker CHECK (
        (revoked_at IS NULL AND revoked_by IS NULL)
        OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL)
    )
) ENGINE=InnoDB;

-- 6. Категории каналов (например, «ИНФОРМАЦИЯ» и «ОБЩЕНИЕ»)
CREATE TABLE channel_categories (
    id           CHAR(36) NOT NULL,
    server_id    CHAR(36) NOT NULL,
    name         VARCHAR(100) NOT NULL,
    position     INT UNSIGNED NOT NULL DEFAULT 0,
    created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_category_server (id, server_id),
    KEY idx_categories_server (server_id, position),
    CONSTRAINT fk_categories_server FOREIGN KEY (server_id) REFERENCES servers (id)
        ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB;

-- 7. Каналы: текстовые, голосовые, новостные.
-- min_role_id: минимальная системная роль для доступа к каналу.
-- Ранги: OWNER=1, ADMIN=2, MODERATOR=3, MEMBER=4.
-- Участник видит канал, когда server_members.role_id <= rooms.min_role_id.
-- Таким образом, дополнительная таблица room_members НЕ нужна.
CREATE TABLE rooms (
    id                CHAR(36) NOT NULL,
    server_id         CHAR(36) NOT NULL,
    category_id       CHAR(36) NULL,
    created_by        CHAR(36) NULL,
    name              VARCHAR(100) NOT NULL,
    topic             VARCHAR(500) NULL,
    room_type         ENUM('text', 'voice', 'announcement') NOT NULL DEFAULT 'text',
    icon_url          VARCHAR(512) NULL,     -- кастомная аватарка/иконка канала Discort
    min_role_id       TINYINT UNSIGNED NOT NULL DEFAULT 4,
    position          INT UNSIGNED NOT NULL DEFAULT 0,
    slowmode_seconds  INT UNSIGNED NOT NULL DEFAULT 0,
    max_voice_users   INT UNSIGNED NULL,
    created_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_room_server (id, server_id),
    KEY idx_rooms_server_position (server_id, position),
    KEY idx_rooms_category_server (category_id, server_id),
    KEY idx_rooms_creator (created_by),
    KEY idx_rooms_min_role (min_role_id),
    CONSTRAINT fk_rooms_server FOREIGN KEY (server_id) REFERENCES servers (id)
        ON DELETE CASCADE ON UPDATE RESTRICT,
    CONSTRAINT fk_rooms_category_server FOREIGN KEY (category_id, server_id)
        REFERENCES channel_categories (id, server_id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT fk_rooms_creator FOREIGN KEY (created_by) REFERENCES users (id)
        ON DELETE SET NULL ON UPDATE RESTRICT,
    CONSTRAINT fk_rooms_min_role FOREIGN KEY (min_role_id) REFERENCES roles (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT chk_rooms_voice_limit CHECK (max_voice_users IS NULL OR max_voice_users > 0)
) ENGINE=InnoDB;

-- 8. Сообщения; исходный текст сохраняется в БД, файлы — в attachments.
CREATE TABLE messages (
    id           CHAR(36) NOT NULL,
    room_id      CHAR(36) NOT NULL,
    sender_id    CHAR(36) NOT NULL,
    reply_to_id  CHAR(36) NULL,
    content      TEXT NULL,
    message_type ENUM('text', 'system') NOT NULL DEFAULT 'text',
    is_pinned    BOOLEAN NOT NULL DEFAULT FALSE,
    is_edited    BOOLEAN NOT NULL DEFAULT FALSE,
    created_at   DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    edited_at    DATETIME(3) NULL,
    deleted_at   DATETIME(3) NULL,
    PRIMARY KEY (id),
    KEY idx_messages_room_created (room_id, created_at),
    KEY idx_messages_sender (sender_id),
    KEY idx_messages_reply (reply_to_id),
    CONSTRAINT fk_messages_room FOREIGN KEY (room_id) REFERENCES rooms (id)
        ON DELETE CASCADE ON UPDATE RESTRICT,
    CONSTRAINT fk_messages_sender FOREIGN KEY (sender_id) REFERENCES users (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT fk_messages_reply FOREIGN KEY (reply_to_id) REFERENCES messages (id)
        ON DELETE SET NULL ON UPDATE RESTRICT
) ENGINE=InnoDB;

-- 9. Вложения (изображения, документы, видео и т.д.)
CREATE TABLE attachments (
    id                CHAR(36) NOT NULL,
    message_id        CHAR(36) NOT NULL,
    file_name         VARCHAR(255) NOT NULL,
    file_url          VARCHAR(1024) NOT NULL,
    mime_type         VARCHAR(100) NOT NULL,
    file_size_bytes   BIGINT UNSIGNED NOT NULL,
    width_px          INT UNSIGNED NULL,
    height_px         INT UNSIGNED NULL,
    uploaded_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_attachments_message (message_id),
    CONSTRAINT fk_attachments_message FOREIGN KEY (message_id) REFERENCES messages (id)
        ON DELETE CASCADE ON UPDATE RESTRICT,
    CONSTRAINT chk_attachments_size CHECK (file_size_bytes > 0)
) ENGINE=InnoDB;

-- 10. Реакции: пользователь может поставить конкретный эмодзи только один раз.
CREATE TABLE message_reactions (
    message_id   CHAR(36) NOT NULL,
    user_id      CHAR(36) NOT NULL,
    emoji_code   VARCHAR(64) NOT NULL,
    created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (message_id, user_id, emoji_code),
    KEY idx_reactions_user (user_id),
    CONSTRAINT fk_reactions_message FOREIGN KEY (message_id) REFERENCES messages (id)
        ON DELETE CASCADE ON UPDATE RESTRICT,
    CONSTRAINT fk_reactions_user FOREIGN KEY (user_id) REFERENCES users (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB;

-- 11. Приглашения. Отдельная сущность вместо одного invite_code в servers.
CREATE TABLE server_invites (
    id           CHAR(36) NOT NULL,
    server_id    CHAR(36) NOT NULL,
    created_by   CHAR(36) NULL,
    code         VARCHAR(32) NOT NULL,
    max_uses     INT UNSIGNED NULL,          -- NULL = без лимита
    uses_count   INT UNSIGNED NOT NULL DEFAULT 0,
    expires_at   DATETIME NULL,              -- NULL = без срока
    is_active    BOOLEAN NOT NULL DEFAULT TRUE,
    created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_invites_code (code),
    KEY idx_invites_server (server_id),
    KEY idx_invites_creator (created_by),
    CONSTRAINT fk_invites_server FOREIGN KEY (server_id) REFERENCES servers (id)
        ON DELETE CASCADE ON UPDATE RESTRICT,
    CONSTRAINT fk_invites_creator FOREIGN KEY (created_by) REFERENCES users (id)
        ON DELETE SET NULL ON UPDATE RESTRICT,
    CONSTRAINT chk_invites_limit CHECK (max_uses IS NULL OR max_uses > 0),
    CONSTRAINT chk_invites_used CHECK (max_uses IS NULL OR uses_count <= max_uses)
) ENGINE=InnoDB;

-- 12. Текущая подписка пользователя: без отдельного справочника планов.
-- UNIQUE(user_id) означает 0 или 1 актуальная запись подписки на пользователя;
-- история платежей в этой упрощённой версии не ведётся.
CREATE TABLE subscriptions (
    id             CHAR(36) NOT NULL,
    user_id        CHAR(36) NOT NULL,
    plan_type      ENUM('FREE', 'PLUS', 'PREMIUM') NOT NULL DEFAULT 'FREE',
    status         ENUM('active', 'trial', 'cancelled', 'expired') NOT NULL DEFAULT 'active',
    starts_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at     DATETIME NULL,
    auto_renew     BOOLEAN NOT NULL DEFAULT FALSE,
    cancelled_at   DATETIME NULL,
    updated_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_subscriptions_user (user_id),
    CONSTRAINT fk_subscriptions_user FOREIGN KEY (user_id) REFERENCES users (id)
        ON DELETE CASCADE ON UPDATE RESTRICT,
    CONSTRAINT chk_subscriptions_period CHECK (expires_at IS NULL OR expires_at > starts_at)
) ENGINE=InnoDB;

-- 13. Дружба/заявки: только одна строка на неупорядоченную пару пользователей.
-- Чтобы не было (A,B) и (B,A), меньший UUID всегда в user_low_id.
CREATE TABLE friendships (
    user_low_id   CHAR(36) NOT NULL,
    user_high_id  CHAR(36) NOT NULL,
    requested_by  CHAR(36) NOT NULL,
    status        ENUM('pending', 'accepted', 'blocked') NOT NULL DEFAULT 'pending',
    created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    accepted_at   DATETIME NULL,
    updated_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (user_low_id, user_high_id),
    KEY idx_friendships_high (user_high_id),
    KEY idx_friendships_requester (requested_by),
    CONSTRAINT fk_friendships_low FOREIGN KEY (user_low_id) REFERENCES users (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT fk_friendships_high FOREIGN KEY (user_high_id) REFERENCES users (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT fk_friendships_requested_by FOREIGN KEY (requested_by) REFERENCES users (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT chk_friendships_order CHECK (user_low_id < user_high_id),
    CONSTRAINT chk_friendships_requester
        CHECK (requested_by = user_low_id OR requested_by = user_high_id)
) ENGINE=InnoDB;

-- ============================================================================
-- ЗАЩИТА СИСТЕМНЫХ РОЛЕЙ
-- Запрет INSERT / UPDATE / DELETE в roles для всех обычных SQL-операций.
-- Важно: администратор БД, который может удалять триггеры или делать TRUNCATE,
-- остаётся привилегированным. Приложению НЕ выдавать ALTER/DROP/CREATE.
-- ============================================================================
DELIMITER $$

CREATE TRIGGER trg_roles_no_insert
BEFORE INSERT ON roles
FOR EACH ROW
BEGIN
    SIGNAL SQLSTATE '45000'
        SET MESSAGE_TEXT = 'Discort roles are fixed: INSERT is forbidden';
END$$

CREATE TRIGGER trg_roles_no_update
BEFORE UPDATE ON roles
FOR EACH ROW
BEGIN
    SIGNAL SQLSTATE '45000'
        SET MESSAGE_TEXT = 'Discort roles are fixed: UPDATE is forbidden';
END$$

CREATE TRIGGER trg_roles_no_delete
BEFORE DELETE ON roles
FOR EACH ROW
BEGIN
    SIGNAL SQLSTATE '45000'
        SET MESSAGE_TEXT = 'Discort roles are fixed: DELETE is forbidden';
END$$

-- При создании сервера его владелец сразу становится участником с ролью OWNER.
CREATE TRIGGER trg_servers_add_owner
AFTER INSERT ON servers
FOR EACH ROW
BEGIN
    INSERT INTO server_members (server_id, user_id, role_id)
    VALUES (NEW.id, NEW.owner_id, 1);
END$$

-- Передача владения сервером намеренно не реализована в данной учебной версии.
CREATE TRIGGER trg_servers_owner_immutable
BEFORE UPDATE ON servers
FOR EACH ROW
BEGIN
    IF NEW.owner_id <> OLD.owner_id THEN
        SIGNAL SQLSTATE '45000'
            SET MESSAGE_TEXT = 'Server ownership transfer is not implemented';
    END IF;
END$$

-- Нельзя самовольно назначать OWNER другому участнику или понижать владельца.
CREATE TRIGGER trg_members_owner_on_insert
BEFORE INSERT ON server_members
FOR EACH ROW
BEGIN
    DECLARE v_owner_id CHAR(36);
    SELECT owner_id INTO v_owner_id FROM servers WHERE id = NEW.server_id;
    IF (NEW.user_id = v_owner_id AND NEW.role_id <> 1)
       OR (NEW.user_id <> v_owner_id AND NEW.role_id = 1) THEN
        SIGNAL SQLSTATE '45000'
            SET MESSAGE_TEXT = 'OWNER must be the server owner only';
    END IF;

    -- Активный бан запрещает повторное вступление на сервер даже по инвайту.
    IF EXISTS (
        SELECT 1 FROM server_bans sb
        WHERE sb.server_id = NEW.server_id
          AND sb.user_id = NEW.user_id
          AND sb.revoked_at IS NULL
          AND (sb.expires_at IS NULL OR sb.expires_at > CURRENT_TIMESTAMP)
    ) THEN
        SIGNAL SQLSTATE '45000'
            SET MESSAGE_TEXT = 'Cannot join server: active ban';
    END IF;
END$$

CREATE TRIGGER trg_members_owner_on_update
BEFORE UPDATE ON server_members
FOR EACH ROW
BEGIN
    IF NEW.user_id <> OLD.user_id OR NEW.server_id <> OLD.server_id THEN
        SIGNAL SQLSTATE '45000'
            SET MESSAGE_TEXT = 'Membership primary key cannot be changed';
    END IF;
    IF (OLD.role_id = 1 AND NEW.role_id <> 1)
       OR (OLD.role_id <> 1 AND NEW.role_id = 1) THEN
        SIGNAL SQLSTATE '45000'
            SET MESSAGE_TEXT = 'OWNER assignment cannot be changed';
    END IF;
END$$

CREATE TRIGGER trg_members_owner_on_delete
BEFORE DELETE ON server_members
FOR EACH ROW
BEGIN
    IF OLD.role_id = 1 THEN
        SIGNAL SQLSTATE '45000'
            SET MESSAGE_TEXT = 'Server owner cannot leave their server';
    END IF;
END$$

-- Нельзя забанить владельца сервера.
CREATE TRIGGER trg_server_bans_before_insert
BEFORE INSERT ON server_bans
FOR EACH ROW
BEGIN
    IF EXISTS (
        SELECT 1 FROM servers s
        WHERE s.id = NEW.server_id AND s.owner_id = NEW.user_id
    ) THEN
        SIGNAL SQLSTATE '45000'
            SET MESSAGE_TEXT = 'Cannot ban the server owner';
    END IF;
END$$

-- Новый активный бан немедленно исключает пользователя из участников.
CREATE TRIGGER trg_server_bans_after_insert
AFTER INSERT ON server_bans
FOR EACH ROW
BEGIN
    IF NEW.revoked_at IS NULL
       AND (NEW.expires_at IS NULL OR NEW.expires_at > CURRENT_TIMESTAMP) THEN
        DELETE FROM server_members
        WHERE server_id = NEW.server_id AND user_id = NEW.user_id;
    END IF;
END$$

-- Повторный бан: обновляем существующую запись (не создаём дубликат).
CREATE TRIGGER trg_server_bans_before_update
BEFORE UPDATE ON server_bans
FOR EACH ROW
BEGIN
    IF NEW.server_id <> OLD.server_id OR NEW.user_id <> OLD.user_id THEN
        SIGNAL SQLSTATE '45000'
            SET MESSAGE_TEXT = 'Cannot change ban primary key';
    END IF;
    IF NEW.revoked_at IS NULL
       AND (NEW.expires_at IS NULL OR NEW.expires_at > CURRENT_TIMESTAMP)
       AND EXISTS (
           SELECT 1 FROM servers s
           WHERE s.id = NEW.server_id AND s.owner_id = NEW.user_id
       ) THEN
        SIGNAL SQLSTATE '45000'
            SET MESSAGE_TEXT = 'Cannot ban the server owner';
    END IF;
END$$

-- Восстановленный или продлённый активный бан тоже исключает участника.
CREATE TRIGGER trg_server_bans_after_update
AFTER UPDATE ON server_bans
FOR EACH ROW
BEGIN
    IF NEW.revoked_at IS NULL
       AND (NEW.expires_at IS NULL OR NEW.expires_at > CURRENT_TIMESTAMP) THEN
        DELETE FROM server_members
        WHERE server_id = NEW.server_id AND user_id = NEW.user_id;
    END IF;
END$$

DELIMITER ;

-- ============================================================================
-- ПРИМЕРЫ ПРОВЕРКИ СХЕМЫ (не выполняются автоматически)
--
-- SELECT * FROM roles;
-- SELECT COUNT(*) AS table_count
-- FROM information_schema.tables
-- WHERE table_schema = 'discort_app' AND table_type = 'BASE TABLE';
--
-- Проверка доступа к каналу (после наполнения БД данными):
-- SELECT r.id, r.name
-- FROM rooms r
-- JOIN server_members sm ON sm.server_id = r.server_id
-- WHERE sm.user_id = 'UUID_ПОЛЬЗОВАТЕЛЯ'
--   AND sm.role_id <= r.min_role_id;
--
-- Обновить аватарку пользователя:
-- UPDATE users SET avatar_url = '/uploads/avatars/me.png' WHERE id = 'UUID_ПОЛЬЗОВАТЕЛЯ';
-- Обновить иконку канала:
-- UPDATE rooms SET icon_url = '/uploads/rooms/general.png' WHERE id = 'UUID_КАНАЛА';
--
-- Проверка активных банов на сервере:
-- SELECT sb.user_id, sb.reason, sb.banned_at, sb.expires_at
-- FROM server_bans sb
-- WHERE sb.server_id = 'UUID_СЕРВЕРА'
--   AND sb.revoked_at IS NULL
--   AND (sb.expires_at IS NULL OR sb.expires_at > NOW());
--
-- Выдать бессрочный бан (при необходимости сначала убедитесь в правах модератора):
-- INSERT INTO server_bans (server_id, user_id, banned_by, reason)
-- VALUES ('UUID_СЕРВЕРА', 'UUID_НАРУШИТЕЛЯ', 'UUID_МОДЕРАТОРА', 'Спам');
--
-- Снять бан досрочно (пользователь не вступит назад автоматически):
-- UPDATE server_bans
-- SET revoked_at = NOW(), revoked_by = 'UUID_МОДЕРАТОРА'
-- WHERE server_id = 'UUID_СЕРВЕРА' AND user_id = 'UUID_НАРУШИТЕЛЯ'
--   AND revoked_at IS NULL;
--
-- Повторный бан после снятия/истечения: UPDATE существующей записи,
-- сброс revoked_at = NULL, revoked_by = NULL, banned_at = NOW(),
-- при необходимости изменить expires_at, reason и banned_by.
--
-- Не входят в модель: личные сообщения, непрочитанные каналы, персональные
-- разрешения в каналах, уведомления, история платежей.
-- Проверку авторизации и доступа к данным должно выполнять приложение.
-- В частности, кто вправе выдавать / снимать бан и банить вышестоящую роль.
-- Истечение бана вычисляется по expires_at; отдельный планировщик не требуется.
-- Для повторного бана сохраняется только последнее состояние (не история банов).
-- ============================================================================
