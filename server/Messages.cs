using System.Security.Claims;
using System.Text.RegularExpressions;
using Dapper;
using MySqlConnector;
using static Discort.Web;

namespace Discort;

internal static partial class Messages
{
    private const int PageSize = 40;

    public static void Map(RouteGroupBuilder api)
    {
        api.MapGet("/rooms/{room}/messages", History);
        api.MapPost("/rooms/{room}/messages", Send);
        api.MapPut("/rooms/{room}/read", Read);
        api.MapPut("/messages/{message}", Edit);
        api.MapDelete("/messages/{message}", Delete);
        api.MapPut("/messages/{message}/pin", Pin);
        api.MapPut("/messages/{message}/reaction", React);
        api.MapGet("/attachments/{attachment}", Download);
    }

    private static async Task<IResult> History(string room, string? before, bool? pinned,
        ClaimsPrincipal user, Store store)
    {
        var id = Id(room);
        var me = user.Me();
        await using var db = await store.Open();
        var channel = await Permissions.Room(db, id, me);
        if (channel.RoomType == "voice") throw new ApiError(400, "Откройте текстовый канал.");
        string? cursor = before is null ? null : Id(before);
        var time = cursor is null ? null : await db.QuerySingleOrDefaultAsync<DateTime?>(
            "SELECT created_at FROM messages WHERE id=@cursor AND room_id=@id", new { cursor, id });
        if (cursor is not null && time is null) throw Missing("Сообщение");
        var rows = (await db.QueryAsync("""
            SELECT m.id,m.sender_id,m.content,m.message_type,m.is_pinned,m.is_edited,m.created_at,m.edited_at,
                   m.reply_to_id,u.username,u.display_name,u.avatar_url,sm.nickname,
                   IF(parent.deleted_at IS NULL,LEFT(parent.content,160),NULL) AS reply_content,
                   reply_author.display_name AS reply_name
            FROM messages m JOIN users u ON u.id=m.sender_id
            LEFT JOIN server_members sm ON sm.server_id=@serverId AND sm.user_id=m.sender_id
            LEFT JOIN messages parent ON parent.id=m.reply_to_id AND parent.room_id=m.room_id
            LEFT JOIN users reply_author ON reply_author.id=parent.sender_id
            WHERE m.room_id=@id AND m.deleted_at IS NULL AND (@pinned=0 OR m.is_pinned=1)
                  AND (@time IS NULL OR m.created_at<@time OR (m.created_at=@time AND m.id<@cursor))
            ORDER BY m.created_at DESC,m.id DESC LIMIT @limit
            """, new { id, channel.ServerId, cursor, time, pinned = pinned == true, limit = PageSize + 1 }))
            .Cast<IDictionary<string, object?>>().ToArray();
        var selected = rows.Take(PageSize).Reverse().ToArray();
        if (selected.Length > 0)
        {
            var ids = selected.Select(row => row["id"]).ToArray();
            var reactions = (await db.QueryAsync("""
                SELECT message_id,emoji_code,COUNT(*) AS count,MAX(user_id=@me) AS mine
                FROM message_reactions WHERE message_id IN @ids GROUP BY message_id,emoji_code
                """, new { ids, me })).ToLookup(row => (string)row.message_id);
            var attachments = (await db.QueryAsync("""
                SELECT id,message_id,file_name,file_url,mime_type,file_size_bytes,width_px,height_px
                FROM attachments WHERE message_id IN @ids ORDER BY uploaded_at,id
                """, new { ids })).ToLookup(row => (string)row.message_id);
            foreach (var row in selected)
            {
                var messageId = (string)row["id"]!;
                row["reactions"] = reactions[messageId].ToArray();
                row["attachments"] = attachments[messageId].ToArray();
            }
        }
        return Results.Ok(new { messages = selected, has_more = rows.Length > PageSize });
    }

    private static async Task<IResult> Send(string room, HttpRequest request, Store store, Uploads uploads, Events events)
    {
        var id = Id(room);
        var me = request.HttpContext.User.Me();
        RoomMessageForm input;
        IFormFile? file = null;
        if (request.HasFormContentType)
        {
            var form = await request.ReadFormAsync(request.HttpContext.RequestAborted);
            if (form.Files.Count != 1) throw new ApiError(400, "К сообщению можно прикрепить один файл.");
            input = new(form["content"], form["reply_to_id"], form["id"]);
            file = form.Files[0];
        }
        else
        {
            input = await request.ReadFromJsonAsync<RoomMessageForm>(request.HttpContext.RequestAborted)
                ?? throw new ApiError(400, "Сообщение пустое.");
        }
        var body = Optional(input.Content, 4000, "Сообщение");
        if (body is null && file is null) throw new ApiError(400, "Напишите сообщение или прикрепите файл.");
        var reply = string.IsNullOrEmpty(input.ReplyToId) ? null : Id(input.ReplyToId);
        var messageId = string.IsNullOrEmpty(input.Id) ? Id() : Id(input.Id);
        var fileId = Id();
        var fileWritten = false;
        var changesComplete = false;
        await using var db = await store.Open();
        var serverId = await Permissions.RoomServer(db, id);
        try
        {
            await db.SerializeServer(serverId, async tx =>
            {
                var roomAccess = await Permissions.Room(db, id, me, tx);
                var membership = await Permissions.Member(db, serverId, me, tx);
                CheckSend(roomAccess, membership);
                if (await db.QuerySingleOrDefaultAsync<string>("""
                    SELECT id FROM messages WHERE id=@messageId AND room_id=@id AND sender_id=@me
                    """, new { messageId, id, me }, tx) is not null) return 0;

                if (roomAccess.SlowmodeSeconds > 0 && !membership.CanModerate)
                {
                    var previous = await db.QuerySingleOrDefaultAsync<DateTime?>("""
                        SELECT MAX(created_at) FROM messages WHERE room_id=@id AND sender_id=@me
                        """, new { id, me }, tx);
                    if (previous?.AddSeconds(roomAccess.SlowmodeSeconds) > DateTime.UtcNow)
                        throw new ApiError(429, $"Медленный режим. Подождите {roomAccess.SlowmodeSeconds} сек.");
                }
                if (reply is not null && await db.QuerySingleOrDefaultAsync<string>("""
                    SELECT id FROM messages WHERE id=@reply AND room_id=@id AND deleted_at IS NULL
                    """, new { reply, id }, tx) is null)
                    throw new ApiError(400, "Ответ возможен на сообщение из текущего канала.");

                await db.ExecuteAsync("""
                    INSERT INTO messages (id,room_id,sender_id,reply_to_id,content,expires_at)
                    SELECT @messageId,id,@me,@reply,@body,
                           TIMESTAMPADD(SECOND, NULLIF(retention_seconds,0), CURRENT_TIMESTAMP(3))
                    FROM rooms WHERE id=@id
                    """, new { messageId, id, me, reply, body }, tx);
                if (file is not null)
                {
                    var attachment = await uploads.SaveAttachment(file, fileId);
                    fileWritten = true;
                    await db.ExecuteAsync("""
                        INSERT INTO attachments (id,message_id,file_name,file_url,mime_type,file_size_bytes)
                        VALUES (@fileId,@messageId,@name,@url,@mime,@length)
                        """, new { fileId, messageId, name = attachment.Name, url = $"/api/attachments/{fileId}",
                            mime = attachment.Mime, length = attachment.Length }, tx);
                }
                await db.ExecuteAsync("""
                    UPDATE server_members SET last_active_at=CURRENT_TIMESTAMP WHERE server_id=@serverId AND user_id=@me
                    """, new { serverId, me }, tx);
                var delivered = await NotifyMembers(db, tx, roomAccess, me, body, reply, messageId);
                changesComplete = true;
                return delivered;
            });
        }
        catch
        {
            if (fileWritten && !changesComplete) uploads.RemoveAttachment(fileId);
            throw;
        }
        await events.Room(db, serverId, id);
        return Results.Ok(new { id = messageId });
    }

    private static Task<int> NotifyMembers(MySqlConnection db, MySqlTransaction tx,
        RoomAccess room, string me, string? body, string? reply, string messageId)
    {
        var names = Mention().Matches(body ?? "").Select(match => match.Groups[1].Value)
            .Distinct(StringComparer.OrdinalIgnoreCase).Take(20).ToArray();
        return db.ExecuteAsync("""
            INSERT INTO notifications (id,user_id,actor_id,kind,room_id,created_at)
            SELECT UUID(),pending.user_id,@me,IF(pending.mentioned,'mention','room'),@roomId,pending.sent
            FROM (
                SELECT u.id AS user_id,sm.notification_level,
                       u.username IN @names OR u.id=parent.sender_id AS mentioned,m.created_at AS sent
                FROM server_members sm JOIN users u ON u.id=sm.user_id
                JOIN messages m ON m.id=@messageId LEFT JOIN messages parent ON parent.id=@reply
                WHERE sm.server_id=@serverId AND sm.role_id<=@minRole AND sm.notification_level<>'none'
                      AND u.id<>@me AND u.deleted_at IS NULL
            ) AS pending
            WHERE pending.notification_level='all' OR pending.mentioned
            """, new { serverId = room.ServerId, minRole = room.MinRoleId, me, names, reply, messageId, roomId = room.Id }, tx);
    }

    private static async Task<IResult> Read(string room, RoomReadForm form, ClaimsPrincipal user, Store store)
    {
        var id = Id(room);
        var me = user.Me();
        var messageId = Id(form.MessageId);
        await using var db = await store.Open();
        _ = await Permissions.Room(db, id, me);
        var time = await db.QuerySingleOrDefaultAsync<DateTime?>(
            "SELECT created_at FROM messages WHERE room_id=@id AND id=@messageId", new { id, messageId })
            ?? throw Missing("Сообщение");
        await db.ExecuteAsync("""
            INSERT INTO room_reads (room_id,user_id,read_at) VALUES (@id,@me,@time)
            ON DUPLICATE KEY UPDATE read_at=GREATEST(read_at,@time)
            """, new { id, me, time });
        await db.ExecuteAsync("""
            UPDATE notifications SET read_at=CURRENT_TIMESTAMP(3)
            WHERE user_id=@me AND room_id=@id AND read_at IS NULL AND created_at<=@time
            """, new { id, me, time });
        return Results.NoContent();
    }

    private static Task<IResult> Edit(string message, EditMessageForm form, ClaimsPrincipal user, Store store, Events events) =>
        Change(message, user.Me(), store, events, async (db, tx, row, access, me) =>
        {
            if (row.SenderId != me) throw Denied();
            CheckSend(row.Room(), access);
            var content = Optional(form.Content, 4000, "Сообщение");
            if (content is null && await db.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM attachments WHERE message_id=@id",
                    new { id = row.Id }, tx) == 0)
                throw new ApiError(400, "Сообщение пустое.");
            await db.ExecuteAsync("""
                UPDATE messages SET content=@content,is_edited=1,edited_at=CURRENT_TIMESTAMP(3) WHERE id=@id
                """, new { id = row.Id, content }, tx);
        });

    private static Task<IResult> Delete(string message, ClaimsPrincipal user, Store store, Events events) =>
        Change(message, user.Me(), store, events, async (db, tx, row, access, me) =>
        {
            if (row.SenderId != me)
            {
                if (!access.CanModerate) throw Denied();
                var rank = await db.QuerySingleOrDefaultAsync<int?>("""
                    SELECT role_id FROM server_members WHERE server_id=@serverId AND user_id=@senderId
                    """, new { row.ServerId, row.SenderId }, tx);
                if (rank <= access.RoleId) throw Denied();
            }
            await db.ExecuteAsync("""
                UPDATE messages SET deleted_at=CURRENT_TIMESTAMP(3),is_pinned=0 WHERE id=@id
                """, new { id = row.Id }, tx);
        });

    private static Task<IResult> Pin(string message, PinForm form, ClaimsPrincipal user, Store store, Events events) =>
        Change(message, user.Me(), store, events, async (db, tx, row, access, _) =>
        {
            if (!access.CanModerate) throw Denied();
            await db.ExecuteAsync("UPDATE messages SET is_pinned=@pinned WHERE id=@id",
                new { id = row.Id, form.Pinned }, tx);
        });

    private static Task<IResult> React(string message, ReactForm form, ClaimsPrincipal user, Store store, Events events) =>
        Change(message, user.Me(), store, events, async (db, tx, row, access, me) =>
        {
            if (access.Muted) throw Denied();
            var emoji = Required(form.Emoji, 32, "Реакция");
            if (emoji.Any(char.IsControl) || emoji.Contains(' ')) throw new ApiError(400, "Неверная реакция.");
            await db.ExecuteAsync(form.Active ? """
                INSERT INTO message_reactions (message_id,user_id,emoji_code) VALUES (@id,@me,@emoji)
                ON DUPLICATE KEY UPDATE emoji_code=@emoji
                """ : """
                DELETE FROM message_reactions WHERE message_id=@id AND user_id=@me AND emoji_code=@emoji
                """, new { id = row.Id, me, emoji }, tx);
        });

    private static async Task<IResult> Change(string message, string me, Store store, Events events,
        Func<MySqlConnection, MySqlTransaction, StoredMessage, Access, string, Task> action)
    {
        var id = Id(message);
        await using var db = await store.Open();
        var serverId = await db.QuerySingleOrDefaultAsync<string>("""
            SELECT r.server_id FROM messages m JOIN rooms r ON r.id=m.room_id WHERE m.id=@id
            """, new { id }) ?? throw Missing("Сообщение");
        var roomId = await db.SerializeServer(serverId, async tx =>
        {
            var row = await db.QuerySingleOrDefaultAsync<StoredMessage>("""
                SELECT m.id,m.sender_id,m.room_id,r.server_id,r.room_type FROM messages m JOIN rooms r ON r.id=m.room_id
                WHERE m.id=@id AND m.deleted_at IS NULL
                """, new { id }, tx) ?? throw Missing("Сообщение");
            _ = await Permissions.Room(db, row.RoomId, me, tx);
            var access = await Permissions.Member(db, serverId, me, tx);
            await action(db, tx, row, access, me);
            return row.RoomId;
        });
        await events.Room(db, serverId, roomId);
        return Results.NoContent();
    }

    private static async Task<IResult> Download(string attachment, bool? download, ClaimsPrincipal user, Store store, Uploads uploads)
    {
        var id = Id(attachment);
        var me = user.Me();
        await using var db = await store.Open();
        var file = await db.QuerySingleOrDefaultAsync<StoredFile>("""
            SELECT a.file_name,a.mime_type FROM attachments a JOIN messages m ON m.id=a.message_id
            JOIN rooms r ON r.id=m.room_id JOIN server_members sm ON sm.server_id=r.server_id AND sm.role_id<=r.min_role_id
            WHERE a.id=@id AND m.deleted_at IS NULL AND sm.user_id=@me
            """, new { id, me }) ?? throw Missing("Файл");
        var path = uploads.AttachmentPath(id);
        if (!File.Exists(path)) throw Missing("Файл");
        var image = file.MimeType is "image/png" or "image/jpeg" or "image/gif" or "image/webp";
        return Results.File(path, image ? file.MimeType : "application/octet-stream",
            !image || download == true ? file.FileName : null, enableRangeProcessing: true);
    }

    private static void CheckSend(RoomAccess room, Access access)
    {
        if (room.RoomType == "voice") throw new ApiError(400, "Откройте текстовый канал.");
        if (access.Muted) throw new ApiError(403, "На сервере у вас действует мут.");
        if (!access.CanSendMessages || (room.RoomType == "announcement" && !access.CanModerate))
            throw Denied();
    }

    [GeneratedRegex(@"(?<![a-zA-Z0-9_])@([a-zA-Z0-9][a-zA-Z0-9_.-]{2,31})(?![a-zA-Z0-9_.-])", RegexOptions.CultureInvariant)]
    private static partial Regex Mention();

    private sealed class StoredMessage
    {
        public string Id { get; init; } = "";
        public string SenderId { get; init; } = "";
        public string RoomId { get; init; } = "";
        public string ServerId { get; init; } = "";
        public string RoomType { get; init; } = "";
        public RoomAccess Room() => new() { RoomType = RoomType };
    }

    private sealed class StoredFile
    {
        public string FileName { get; init; } = "";
        public string MimeType { get; init; } = "";
    }

    private sealed record RoomMessageForm(string? Content, string? ReplyToId, string? Id);
    private sealed record RoomReadForm(string? MessageId);
    private sealed record EditMessageForm(string? Content);
    private sealed record PinForm(bool Pinned);
    private sealed record ReactForm(string? Emoji, bool Active);
}
