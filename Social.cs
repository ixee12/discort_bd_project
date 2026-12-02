using System.Security.Claims;
using Dapper;
using MySqlConnector;
using static Discort.Web;

namespace Discort;

internal static class Social
{
    public static void Map(RouteGroupBuilder api)
    {
        api.MapGet("/state", State);
        api.MapGet("/users/search", Lookup);
        api.MapPut("/friends/{target}/{action}", Friendship);
        api.MapGet("/direct/{target}", DirectHistory);
        api.MapPost("/direct/{target}", SendDirect);
        api.MapPut("/direct/{target}/read", ReadDirect);
        api.MapPut("/direct/{target}/{message}", EditDirect);
        api.MapDelete("/direct/{target}/{message}", DeleteDirect);
        api.MapGet("/inbox", Inbox);
        api.MapPut("/inbox/read", ReadInbox);
    }

    private static async Task<IResult> State(ClaimsPrincipal user, Store store, Presence presence)
    {
        var me = user.Me();
        await using var db = await store.Open();
        var servers = await db.QueryAsync("""
            SELECT s.id,s.name,s.icon_url,s.visibility,s.description,s.owner_id,sm.role_id,sm.notification_level,
                   EXISTS (SELECT 1 FROM rooms r JOIN messages m ON m.room_id=r.id AND m.sender_id<>@me AND m.deleted_at IS NULL
                       LEFT JOIN room_reads rr ON rr.room_id=r.id AND rr.user_id=@me
                       WHERE r.server_id=s.id AND sm.role_id<=r.min_role_id
                         AND m.created_at>GREATEST(COALESCE(rr.read_at,sm.joined_at),sm.joined_at)) unread
            FROM server_members sm JOIN servers s ON s.id=sm.server_id
            WHERE sm.user_id=@me ORDER BY sm.joined_at,s.id
            """, new { me });
        var friends = (await db.QueryAsync("""
            SELECT u.id,u.username,u.display_name,u.avatar_url,u.banner_url,u.status,u.bio,f.status AS relationship,f.requested_by,
                   (SELECT COUNT(*) FROM direct_messages dm WHERE dm.recipient_id=@me AND dm.sender_id=u.id
                       AND dm.read_at IS NULL AND dm.deleted_at IS NULL) AS unread
            FROM friendships f JOIN users u ON u.id=IF(f.user_low_id=@me,f.user_high_id,f.user_low_id)
            WHERE (f.user_low_id=@me OR f.user_high_id=@me) AND u.deleted_at IS NULL
                  AND (f.status<>'blocked' OR f.requested_by=@me)
            ORDER BY u.display_name,u.id
            """, new { me })).Select(row => presence.Apply((IDictionary<string, object?>)row)).ToArray();
        var roles = await db.QueryAsync("SELECT id,code,name,color,priority FROM roles ORDER BY id");
        var subscription = await db.QuerySingleOrDefaultAsync("""
            SELECT plan_type,IF(status IN ('active','trial') AND expires_at<=CURRENT_TIMESTAMP,'expired',status) AS status,
                   starts_at,expires_at,auto_renew,cancelled_at FROM subscriptions WHERE user_id=@me
            """, new { me });
        var unread = await db.ExecuteScalarAsync<int>($"""
            SELECT COUNT(*) FROM notifications n WHERE n.user_id=@me AND n.read_at IS NULL AND {InboxVisible}
            """, new { me });
        return Results.Ok(new { servers, friends, roles, subscription, unread });
    }

    private static async Task<IResult> Lookup(string? q, ClaimsPrincipal user, Store store, Presence presence)
    {
        var search = Required(q, 64, "Имя пользователя");
        var me = user.Me();
        await using var db = await store.Open();
        var results = await db.QueryAsync("""
            SELECT u.id,u.username,u.display_name,u.avatar_url,u.status,f.status AS relationship,f.requested_by
            FROM users u LEFT JOIN friendships f ON f.user_low_id=LEAST(u.id,@me) AND f.user_high_id=GREATEST(u.id,@me)
            WHERE u.id<>@me AND u.deleted_at IS NULL AND (LOCATE(@search,u.username)>0 OR LOCATE(@search,u.display_name)>0)
                  AND (f.status IS NULL OR f.status<>'blocked' OR f.requested_by=@me)
            ORDER BY u.username=@search DESC,u.username LIMIT 30
            """, new { search, me });
        return Results.Ok(results.Select(row => presence.Apply((IDictionary<string, object?>)row)).ToArray());
    }

    private static async Task<IResult> Friendship(string target, string action, ClaimsPrincipal user, Store store, Events events)
    {
        var me = user.Me();
        var other = Id(target);
        var (low, high) = Pair(me, other);
        var operation = Choice(action, "Действие", "request", "accept", "remove", "block", "unblock");
        await using var db = await store.Open();
        await using var tx = await db.BeginTransactionAsync();
        await LockPair(db, tx, low, high);
        var existing = await Relation(db, low, high, tx);
        if (existing?.Status == "blocked" && existing.RequestedBy != me)
            throw Missing("Пользователь");
        switch (operation)
        {
            case "request" when existing is null:
                await db.ExecuteAsync("""
                    INSERT INTO friendships (user_low_id,user_high_id,requested_by,status)
                    VALUES (@low,@high,@me,'pending')
                    """, new { low, high, me }, tx);
                await Notice(db, tx, other, me, "friend_request");
                break;
            case "request" when existing is { Status: "pending" } && existing.RequestedBy == me:
                break;
            case "accept" when existing is { Status: "pending" } && existing.RequestedBy != me:
                await db.ExecuteAsync("""
                    UPDATE friendships SET status='accepted',accepted_at=CURRENT_TIMESTAMP
                    WHERE user_low_id=@low AND user_high_id=@high
                    """, new { low, high }, tx);
                await Notice(db, tx, other, me, "friend_accepted");
                break;
            case "remove" when existing is { Status: "pending" or "accepted" }:
            case "unblock" when existing is { Status: "blocked" }:
                await db.ExecuteAsync("DELETE FROM friendships WHERE user_low_id=@low AND user_high_id=@high",
                    new { low, high }, tx);
                break;
            case "block":
                await db.ExecuteAsync("""
                    INSERT INTO friendships (user_low_id,user_high_id,requested_by,status)
                    VALUES (@low,@high,@me,'blocked')
                    ON DUPLICATE KEY UPDATE requested_by=@me,status='blocked',accepted_at=NULL
                    """, new { low, high, me }, tx);
                break;
            default:
                throw new ApiError(409, "Состояние заявки уже изменилось. Обновите список друзей.");
        }
        await tx.CommitAsync();
        await events.For([me, other], "state");
        return Results.NoContent();
    }

    private static async Task<IResult> DirectHistory(string target, string? before, ClaimsPrincipal user, Store store)
    {
        var me = user.Me();
        var other = Id(target);
        var (low, high) = Pair(me, other);
        await using var db = await store.Open();
        await CheckFriends(db, low, high);
        string? cursor = before is null ? null : Id(before);
        var time = cursor is null ? null : await db.QuerySingleOrDefaultAsync<DateTime?>($"""
            SELECT created_at FROM direct_messages WHERE id=@cursor AND {DirectPair}
            """, new { cursor, me, other });
        if (cursor is not null && time is null) throw Missing("Сообщение");
        var rows = (await db.QueryAsync($"""
            SELECT m.id,m.sender_id,m.content,m.created_at,m.edited_at,m.read_at,u.username,u.display_name,u.avatar_url
            FROM direct_messages m JOIN users u ON u.id=m.sender_id WHERE {DirectPair} AND m.deleted_at IS NULL
              AND (@time IS NULL OR m.created_at<@time OR (m.created_at=@time AND m.id<@cursor))
            ORDER BY m.created_at DESC,m.id DESC LIMIT 41
            """, new { me, other, cursor, time })).ToArray();
        return Results.Ok(new { messages = rows.Take(40).Reverse(), has_more = rows.Length > 40 });
    }

    private static async Task<IResult> SendDirect(string target, DirectForm form, ClaimsPrincipal user, Store store, Events events)
    {
        var me = user.Me();
        var other = Id(target);
        var (low, high) = Pair(me, other);
        var id = form.Id is null ? Id() : Id(form.Id);
        var content = Required(form.Content, 4000, "Сообщение");
        await using var db = await store.Open();
        await using var tx = await db.BeginTransactionAsync();
        await LockPair(db, tx, low, high);
        await CheckFriends(db, low, high, tx);
        if (await db.QuerySingleOrDefaultAsync<string>("""
            SELECT id FROM direct_messages WHERE id=@id AND sender_id=@me AND recipient_id=@other
            """, new { id, me, other }, tx) is null)
        {
            await db.ExecuteAsync("""
                INSERT INTO direct_messages (id,sender_id,recipient_id,content) VALUES (@id,@me,@other,@content)
                """, new { id, me, other, content }, tx);
            await db.ExecuteAsync("""
                INSERT INTO notifications (id,user_id,actor_id,kind,created_at)
                SELECT @noticeId,@other,@me,'direct',created_at FROM direct_messages WHERE id=@id
                """, new { id, me, other, noticeId = Id() }, tx);
        }
        await tx.CommitAsync();
        await events.For([me, other], "direct", users: [me, other]);
        return Results.Ok(new { id });
    }

    private static async Task<IResult> ReadDirect(string target, ReadDirectForm form, ClaimsPrincipal user, Store store)
    {
        var me = user.Me();
        var other = Id(target);
        var (low, high) = Pair(me, other);
        var id = Id(form.MessageId);
        await using var db = await store.Open();
        await CheckFriends(db, low, high);
        var time = await db.QuerySingleOrDefaultAsync<DateTime?>($"""
            SELECT created_at FROM direct_messages WHERE id=@id AND {DirectPair}
            """, new { id, me, other }) ?? throw Missing("Сообщение");
        await db.ExecuteAsync("""
            UPDATE direct_messages SET read_at=CURRENT_TIMESTAMP(3)
            WHERE sender_id=@other AND recipient_id=@me AND read_at IS NULL AND created_at<=@time
            """, new { me, other, time });
        await db.ExecuteAsync("""
            UPDATE notifications SET read_at=CURRENT_TIMESTAMP(3)
            WHERE user_id=@me AND actor_id=@other AND kind='direct' AND read_at IS NULL AND created_at<=@time
            """, new { me, other, time });
        return Results.NoContent();
    }

    private static Task<IResult> EditDirect(string target, string message, DirectForm form,
        ClaimsPrincipal user, Store store, Events events) =>
        ChangeDirect(target, message, user.Me(), Required(form.Content, 4000, "Сообщение"), store, events);

    private static Task<IResult> DeleteDirect(string target, string message, ClaimsPrincipal user, Store store, Events events) =>
        ChangeDirect(target, message, user.Me(), null, store, events);

    private static async Task<IResult> ChangeDirect(string target, string message, string me, string? content,
        Store store, Events events)
    {
        var other = Id(target);
        var (low, high) = Pair(me, other);
        var id = Id(message);
        await using var db = await store.Open();
        await using var tx = await db.BeginTransactionAsync();
        await LockPair(db, tx, low, high);
        await CheckFriends(db, low, high, tx);
        var update = content is null ? "deleted_at=CURRENT_TIMESTAMP(3)" : "content=@content,edited_at=CURRENT_TIMESTAMP(3)";
        var changed = await db.ExecuteAsync($"""
            UPDATE direct_messages SET {update} WHERE id=@id AND sender_id=@me AND recipient_id=@other AND deleted_at IS NULL
            """, new { id, me, other, content }, tx);
        if (changed == 0) throw Missing("Сообщение");
        await tx.CommitAsync();
        await events.For([me, other], "direct", users: [me, other]);
        return Results.NoContent();
    }

    private static async Task<IResult> Inbox(ClaimsPrincipal user, Store store)
    {
        var me = user.Me();
        await using var db = await store.Open();
        return Results.Ok(await db.QueryAsync($"""
            SELECT n.id,n.actor_id,n.kind,n.room_id,n.created_at,n.read_at,u.display_name,u.username,u.avatar_url,
                   r.server_id,r.name AS room_name
            FROM notifications n JOIN users u ON u.id=n.actor_id LEFT JOIN rooms r ON r.id=n.room_id
            WHERE n.user_id=@me AND {InboxVisible} ORDER BY n.created_at DESC,n.id DESC LIMIT 100
            """, new { me }));
    }

    private static async Task<IResult> ReadInbox(ReadInboxForm form, ClaimsPrincipal user, Store store)
    {
        var me = user.Me();
        var id = form.Id is null ? null : Id(form.Id);
        await using var db = await store.Open();
        await db.ExecuteAsync("""
            UPDATE notifications SET read_at=CURRENT_TIMESTAMP(3) WHERE user_id=@me AND read_at IS NULL
                  AND (@id IS NULL OR id=@id)
            """, new { me, id });
        return Results.NoContent();
    }

    private static Task<int> Notice(MySqlConnection db, MySqlTransaction tx, string recipient, string actor, string kind) =>
        db.ExecuteAsync("INSERT INTO notifications (id,user_id,actor_id,kind) VALUES (@id,@recipient,@actor,@kind)",
            new { id = Id(), recipient, actor, kind }, tx);

    private static async Task LockPair(MySqlConnection db, MySqlTransaction tx, string low, string high)
    {
        var count = (await db.QueryAsync<string>("""
            SELECT id FROM users WHERE id IN (@low,@high) AND deleted_at IS NULL ORDER BY id FOR UPDATE
            """, new { low, high }, tx)).Count();
        if (count != 2) throw Missing("Пользователь");
    }

    private static async Task CheckFriends(MySqlConnection db, string low, string high, MySqlTransaction? tx = null)
    {
        if ((await Relation(db, low, high, tx))?.Status != "accepted")
            throw new ApiError(403, "Личные сообщения доступны между друзьями.");
    }

    private static Task<Relationship?> Relation(MySqlConnection db, string low, string high, MySqlTransaction? tx = null) =>
        db.QuerySingleOrDefaultAsync<Relationship>("""
            SELECT status,requested_by FROM friendships WHERE user_low_id=@low AND user_high_id=@high
            """, new { low, high }, tx);

    private static (string Low, string High) Pair(string me, string other)
    {
        if (me == other) throw new ApiError(400, "Выберите другого пользователя.");
        return string.CompareOrdinal(me, other) < 0 ? (me, other) : (other, me);
    }

    private const string DirectPair = """
        ((sender_id=@me AND recipient_id=@other) OR (sender_id=@other AND recipient_id=@me))
        """;

    private const string InboxVisible = """
        (n.room_id IS NULL OR EXISTS (SELECT 1 FROM rooms v
          JOIN server_members sm ON sm.server_id=v.server_id AND sm.user_id=@me AND sm.role_id<=v.min_role_id
          WHERE v.id=n.room_id))
        """;

    private sealed class Relationship
    {
        public string Status { get; init; } = "";
        public string RequestedBy { get; init; } = "";
    }

    private sealed record DirectForm(string? Content, string? Id);
    private sealed record ReadDirectForm(string? MessageId);
    private sealed record ReadInboxForm(string? Id);
}
