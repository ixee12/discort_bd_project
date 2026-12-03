using System.Security.Claims;
using System.Security.Cryptography;
using Dapper;
using MySqlConnector;
using static Discort.Web;

namespace Discort;

internal static partial class Communities
{
    public static void Map(RouteGroupBuilder api)
    {
        api.MapGet("/discover", Discover);
        api.MapPost("/servers", CreateServer);
        api.MapGet("/servers/{server}", GetServer);
        api.MapPut("/servers/{server}", EditServer);
        api.MapDelete("/servers/{server}", DeleteServer);
        api.MapPost("/servers/{server}/join", JoinPublic);
        api.MapDelete("/servers/{server}/membership", Leave);
        api.MapPut("/servers/{server}/membership", Notifications);
        api.MapPut("/servers/{server}/membership/nickname", Nickname);
        api.MapPost("/servers/{server}/categories", (string server, CategoryForm form, ClaimsPrincipal user, Store store, Events events) =>
            SaveCategory(server, null, form, user, store, events));
        api.MapPut("/servers/{server}/categories/{category}", SaveCategory);
        api.MapDelete("/servers/{server}/categories/{category}", DeleteCategory);
        api.MapPost("/servers/{server}/rooms", (string server, RoomForm form, ClaimsPrincipal user, Store store, Events events, Voice voice) =>
            SaveRoom(server, null, form, user, store, events, voice));
        api.MapPut("/servers/{server}/rooms/{room}", SaveRoom);
        api.MapDelete("/servers/{server}/rooms/{room}", DeleteRoom);
        api.MapGet("/servers/{server}/invites", ListInvites);
        api.MapPost("/servers/{server}/invites", CreateInvite);
        api.MapDelete("/servers/{server}/invites/{invite}", CancelInvite);
        api.MapPost("/invites/redeem", Redeem);
        api.MapPut("/servers/{server}/members/{target}/role", SetRole);
        api.MapPut("/servers/{server}/members/{target}/mute", SetMute);
        api.MapDelete("/servers/{server}/members/{target}", Kick);
        api.MapGet("/servers/{server}/bans", ListBans);
        api.MapPut("/servers/{server}/bans/{target}", Ban);
        api.MapDelete("/servers/{server}/bans/{target}", RevokeBan);
    }

    private static async Task<IResult> Discover(string? q, ClaimsPrincipal user, Store store)
    {
        var search = Optional(q, 100, "Поиск") ?? "";
        await using var db = await store.Open();
        return Results.Ok(await db.QueryAsync("""
            SELECT s.id, s.name, s.description, s.icon_url, s.banner_url, s.member_limit, s.visibility,
                   (SELECT COUNT(*) FROM server_members x WHERE x.server_id=s.id) member_count,
                   sm.user_id IS NOT NULL AS is_member
            FROM servers s
            LEFT JOIN server_members sm ON sm.server_id=s.id AND sm.user_id=@me
            WHERE (s.visibility='public' OR sm.user_id IS NOT NULL)
              AND (@search='' OR LOCATE(@search,s.name)>0)
            ORDER BY (s.name=@search) DESC, is_member DESC, member_count DESC, s.name, s.id LIMIT 60
            """, new { me = user.Me(), search }));
    }

    private static async Task<IResult> CreateServer(ServerForm form, ClaimsPrincipal user, Store store, Events events)
    {
        var id = Id();
        var me = user.Me();
        var data = ServerValues(form, id, me);
        await using var db = await store.Open();
        await using var tx = await db.BeginTransactionAsync();
        await db.ExecuteAsync("""
            INSERT INTO servers (id, owner_id, name, description, visibility, icon_url, banner_url, member_limit)
            VALUES (@id,@me,@name,@description,@visibility,@icon,@banner,@limit)
            """, data, tx);
        var category = Id();
        await db.ExecuteAsync("""
            INSERT INTO channel_categories (id,server_id,name,position) VALUES (@category,@id,'Основное',0)
            """, new { category, id }, tx);
        await db.ExecuteAsync("""
            INSERT INTO rooms (id,server_id,category_id,created_by,name,room_type,position)
            VALUES (@text,@id,@category,@me,'общий','text',0),
                   (@voice,@id,@category,@me,'гостиная','voice',1)
            """, new { text = Id(), voice = Id(), id, category, me }, tx);
        await tx.CommitAsync();
        await events.For([me], "state");
        return Results.Ok(new { id });
    }

    private static async Task<IResult> GetServer(string server, ClaimsPrincipal user, Store store, Presence presence, Voice voice)
    {
        var id = Id(server);
        var me = user.Me();
        var roster = await voice.Participants(id);
        await using var db = await store.Open();
        var access = await Permissions.Member(db, id, me);
        var details = await db.QuerySingleOrDefaultAsync("""
            SELECT s.id, s.name, s.description, s.icon_url, s.banner_url, s.owner_id,
                   s.visibility, s.member_limit, sm.notification_level, sm.nickname
            FROM servers s JOIN server_members sm ON sm.server_id=s.id AND sm.user_id=@me
            WHERE s.id=@id
            """, new { id, me }) ?? throw Missing("Сервер");
        var categories = await db.QueryAsync("""
            SELECT id,name,position FROM channel_categories WHERE server_id=@id ORDER BY position,name,id
            """, new { id });
        var rooms = await db.QueryAsync("""
            SELECT r.id,r.category_id,r.name,r.topic,r.room_type,r.icon_url,r.min_role_id,r.position,
                   r.slowmode_seconds,r.max_voice_users,r.retention_seconds,
                   CASE WHEN r.room_type IN ('text','announcement') THEN (
                       SELECT m.created_at FROM messages m
                       WHERE m.room_id=r.id AND m.deleted_at IS NULL
                       ORDER BY m.created_at DESC LIMIT 1
                   ) END AS last_message_at,
                   EXISTS (SELECT 1 FROM messages m WHERE m.room_id=r.id AND m.sender_id<>@me
                       AND m.deleted_at IS NULL AND m.created_at>GREATEST(COALESCE(rr.read_at,sm.joined_at),sm.joined_at)) AS unread
            FROM rooms r
            JOIN server_members sm ON sm.server_id=r.server_id AND sm.user_id=@me AND sm.role_id<=r.min_role_id
            LEFT JOIN room_reads rr ON rr.room_id=r.id AND rr.user_id=@me
            WHERE r.server_id=@id ORDER BY r.position,r.name,r.id
            """, new { id, me });
        var members = (await db.QueryAsync("""
            SELECT u.id,u.username,u.display_name,u.avatar_url,u.banner_url,u.status,u.bio,sm.role_id,sm.nickname,
                   sm.is_muted AND (sm.muted_until IS NULL OR sm.muted_until>CURRENT_TIMESTAMP) AS muted,
                   sm.muted_until
            FROM server_members sm JOIN users u ON u.id=sm.user_id AND u.deleted_at IS NULL
            WHERE sm.server_id=@id ORDER BY sm.role_id,u.display_name,u.id
            """, new { id })).Select(row => presence.Apply((IDictionary<string, object?>)row)).ToArray();
        var visibleVoiceRooms = rooms.Where(room => (string)room.room_type == "voice")
            .Select(room => (string)room.id).ToHashSet();
        var voiceParticipants = roster.Where(room => visibleVoiceRooms.Contains(room.Key))
            .ToDictionary(room => room.Key, room => room.Value);
        return Results.Ok(new { server = details, access, categories, rooms, members, voiceParticipants });
    }

    private static async Task<IResult> EditServer(string server, ServerForm form, ClaimsPrincipal user, Store store, Events events)
    {
        var id = Id(server);
        var me = user.Me();
        var data = ServerValues(form, id, me);
        await using var db = await store.Open();
        await db.SerializeServer(id, async tx =>
        {
            if (!(await Permissions.Member(db, id, me, tx)).CanManageServer) throw Denied();
            return await db.ExecuteAsync("""
                UPDATE servers SET name=@name,description=@description,visibility=@visibility,
                       icon_url=@icon,banner_url=@banner,member_limit=@limit WHERE id=@id
                """, data, tx);
        });
        await events.Server(db, id);
        return Results.NoContent();
    }

    private static async Task<IResult> DeleteServer(string server, ClaimsPrincipal user, Store store, Events events, Voice voice)
    {
        var id = Id(server);
        var me = user.Me();
        await using var db = await store.Open();
        var impacted = await db.SerializeServer(id, async tx =>
        {
            if ((await Permissions.Member(db, id, me, tx)).RoleId != 1) throw Denied();
            return await DeleteServerRows(db, tx, id);
        });
        await voice.RecheckServer(id);
        await events.For(impacted, "server", serverId: id);
        return Results.NoContent();
    }

    internal static async Task<string[]> DeleteServerRows(MySqlConnection db, MySqlTransaction tx, string id)
    {
        var users = (await db.QueryAsync<string>("SELECT user_id FROM server_members WHERE server_id=@id",
            new { id }, tx)).ToArray();
        await db.ExecuteAsync("UPDATE rooms SET category_id=NULL WHERE server_id=@id AND category_id IS NOT NULL", new { id }, tx);
        await db.ExecuteAsync("DELETE FROM servers WHERE id=@id", new { id }, tx);
        return users;
    }

    private static async Task<IResult> JoinPublic(string server, ClaimsPrincipal user, Store store, Events events)
    {
        var id = Id(server);
        var me = user.Me();
        await using var db = await store.Open();
        await db.SerializeServer(id, async tx =>
        {
            if (await db.ExecuteScalarAsync<string>("SELECT visibility FROM servers WHERE id=@id", new { id }, tx)
                != "public")
                throw Denied();
            return await Join(db, tx, id, me);
        });
        await events.Server(db, id);
        return Results.Ok(new { id });
    }

    private static async Task<int> Join(MySqlConnection db, MySqlTransaction tx, string id, string me)
    {
        if (await db.ExecuteScalarAsync<int>("""
            SELECT EXISTS(SELECT 1 FROM server_members WHERE server_id=@id AND user_id=@me)
            """, new { id, me }, tx) != 0) return 0;
        if (await db.ExecuteScalarAsync<int>("""
            SELECT EXISTS(SELECT 1 FROM server_bans WHERE server_id=@id AND user_id=@me AND revoked_at IS NULL
                AND (expires_at IS NULL OR expires_at>CURRENT_TIMESTAMP))
            """, new { id, me }, tx) != 0) throw new ApiError(403, "На этом сервере у вас действует бан.");
        var full = await db.ExecuteScalarAsync<int>("""
            SELECT (SELECT COUNT(*) FROM server_members WHERE server_id=@id) >= member_limit FROM servers WHERE id=@id
            """, new { id }, tx);
        if (full != 0) throw new ApiError(409, "На сервере достигнут лимит участников.");
        return await db.ExecuteAsync("INSERT INTO server_members (server_id,user_id) VALUES (@id,@me)", new { id, me }, tx);
    }

    private static async Task<IResult> Leave(string server, ClaimsPrincipal user, Store store, Events events, Voice voice)
    {
        var id = Id(server);
        var me = user.Me();
        await using var db = await store.Open();
        await db.SerializeServer(id, async tx =>
        {
            if ((await Permissions.Member(db, id, me, tx)).RoleId == 1)
                throw new ApiError(409, "Владелец может удалить сервер в настройках.");
            return await RemoveMember(db, tx, id, me);
        });
        await MembershipChanged(db, id, me, events, voice);
        return Results.NoContent();
    }

    private static async Task<IResult> Notifications(string server, NotificationForm form, ClaimsPrincipal user, Store store)
    {
        var id = Id(server);
        var me = user.Me();
        var level = Choice(form.Level, "Уведомления", "all", "mentions", "none");
        await using var db = await store.Open();
        _ = await Permissions.Member(db, id, me);
        await db.ExecuteAsync("""
            UPDATE server_members SET notification_level=@level WHERE server_id=@id AND user_id=@me
            """, new { id, me, level });
        return Results.NoContent();
    }

    private static async Task<IResult> Nickname(string server, NicknameForm form, ClaimsPrincipal user, Store store, Events events)
    {
        var id = Id(server);
        var me = user.Me();
        var nickname = Optional(form.Nickname, 64, "Имя на сервере");
        await using var db = await store.Open();
        _ = await Permissions.Member(db, id, me);
        await db.ExecuteAsync("UPDATE server_members SET nickname=@nickname WHERE server_id=@id AND user_id=@me",
            new { id, me, nickname });
        await events.Server(db, id);
        return Results.NoContent();
    }

    private static async Task<IResult> SaveCategory(string server, string? category, CategoryForm form,
        ClaimsPrincipal user, Store store, Events events)
    {
        var serverId = Id(server);
        var creating = category is null;
        var id = creating ? Id() : Id(category);
        var name = Required(form.Name, 100, "Категория");
        var position = Range(form.Position ?? 0, 0, 100000, "Позиция");
        await using var db = await store.Open();
        await db.SerializeServer(serverId, async tx =>
        {
            if (!(await Permissions.Member(db, serverId, user.Me(), tx)).CanManageChannels) throw Denied();
            if (!creating) await CheckCategory(db, tx, serverId, id);
            return await db.ExecuteAsync(creating ? """
                INSERT INTO channel_categories (id,server_id,name,position) VALUES (@id,@serverId,@name,@position)
                """ : """
                UPDATE channel_categories SET name=@name,position=@position WHERE id=@id AND server_id=@serverId
                """, new { id, serverId, name, position }, tx);
        });
        await events.Server(db, serverId);
        return Results.Ok(new { id });
    }

    private static async Task<IResult> DeleteCategory(string server, string category, ClaimsPrincipal user, Store store, Events events)
    {
        var serverId = Id(server);
        var id = Id(category);
        await using var db = await store.Open();
        await db.SerializeServer(serverId, async tx =>
        {
            if (!(await Permissions.Member(db, serverId, user.Me(), tx)).CanManageChannels) throw Denied();
            await CheckCategory(db, tx, serverId, id);
            await db.ExecuteAsync("UPDATE rooms SET category_id=NULL WHERE category_id=@id AND server_id=@serverId",
                new { id, serverId }, tx);
            return await db.ExecuteAsync("DELETE FROM channel_categories WHERE id=@id AND server_id=@serverId",
                new { id, serverId }, tx);
        });
        await events.Server(db, serverId);
        return Results.NoContent();
    }

    private static async Task<IResult> SaveRoom(string server, string? room, RoomForm form, ClaimsPrincipal user,
        Store store, Events events, Voice voice)
    {
        var serverId = Id(server);
        var creating = room is null;
        var id = creating ? Id() : Id(room);
        var me = user.Me();
        var name = Required(form.Name, 100, "Название канала");
        var topic = Optional(form.Topic, 500, "Описание канала");
        var type = Choice(form.RoomType ?? "text", "Тип канала", "text", "voice", "announcement");
        var category = form.CategoryId is null ? null : Id(form.CategoryId);
        var minRole = Range(form.MinRoleId ?? 4, 1, 4, "Минимальная роль");
        var position = Range(form.Position ?? 0, 0, 100000, "Позиция");
        var slow = Range(form.SlowmodeSeconds ?? 0, 0, 21600, "Медленный режим");
        int? retention = type == "text" ? form.RetentionSeconds : 0;
        if (retention is not (null or 0 or 30 or 300 or 900 or 3600 or 86400))
            throw new ApiError(400, "Выберите доступный срок автоудаления сообщений.");
        int? capacity = type == "voice" && form.MaxVoiceUsers is int count ? Range(count, 1, 8, "Лимит голоса") : null;
        var icon = Uploads.ImageUrl(form.IconUrl);
        await using var db = await store.Open();
        await db.SerializeServer(serverId, async tx =>
        {
            var access = await Permissions.Member(db, serverId, me, tx);
            if (!access.CanManageChannels || minRole < access.RoleId) throw Denied();
            if (category is not null) await CheckCategory(db, tx, serverId, category);
            if (!creating)
            {
                var existing = await CheckRoom(db, tx, serverId, id);
                if (existing < access.RoleId) throw Denied();
            }
            return await db.ExecuteAsync(creating ? """
                INSERT INTO rooms (id,server_id,category_id,created_by,name,topic,room_type,
                                   min_role_id,position,slowmode_seconds,max_voice_users,icon_url,retention_seconds)
                VALUES (@id,@serverId,@category,@me,@name,@topic,@type,@minRole,@position,@slow,@capacity,@icon,COALESCE(@retention,0))
                """ : """
                UPDATE rooms SET category_id=@category,name=@name,topic=@topic,room_type=@type,min_role_id=@minRole,
                       position=@position,slowmode_seconds=@slow,max_voice_users=@capacity,icon_url=@icon,
                       retention_seconds=COALESCE(@retention,retention_seconds)
                WHERE id=@id AND server_id=@serverId
                """, new { id, serverId, category, me, name, topic, type, minRole, position, slow, capacity, icon, retention }, tx);
        });
        if (!creating) await voice.RecheckServer(serverId);
        await events.Server(db, serverId);
        return Results.Ok(new { id });
    }

    private static async Task<IResult> DeleteRoom(string server, string room, ClaimsPrincipal user, Store store,
        Events events, Voice voice)
    {
        var serverId = Id(server);
        var id = Id(room);
        await using var db = await store.Open();
        await db.SerializeServer(serverId, async tx =>
        {
            var access = await Permissions.Member(db, serverId, user.Me(), tx);
            if (!access.CanManageChannels || await CheckRoom(db, tx, serverId, id) < access.RoleId) throw Denied();
            return await db.ExecuteAsync("DELETE FROM rooms WHERE id=@id AND server_id=@serverId", new { id, serverId }, tx);
        });
        await voice.RecheckServer(serverId);
        await events.Server(db, serverId);
        return Results.NoContent();
    }

    private static async Task CheckCategory(MySqlConnection db, MySqlTransaction tx, string serverId, string id)
    {
        if (await db.QuerySingleOrDefaultAsync<string>(
                "SELECT id FROM channel_categories WHERE id=@id AND server_id=@serverId", new { id, serverId }, tx) is null)
            throw Missing("Раздел");
    }

    private static async Task<int> CheckRoom(MySqlConnection db, MySqlTransaction tx, string serverId, string id) =>
        await db.QuerySingleOrDefaultAsync<int?>(
            "SELECT min_role_id FROM rooms WHERE id=@id AND server_id=@serverId", new { id, serverId }, tx)
            ?? throw Missing("Канал");

    private static object ServerValues(ServerForm form, string id, string me) => new
    {
        id, me,
        name = Required(form.Name, 100, "Название сервера"),
        description = Optional(form.Description, 1000, "Описание"),
        visibility = Choice(form.Visibility ?? "private", "Доступ", "public", "private"),
        icon = Uploads.ImageUrl(form.IconUrl),
        banner = Uploads.ImageUrl(form.BannerUrl),
        limit = Range(form.MemberLimit ?? 5000, 1, 100000, "Лимит участников")
    };

    private static async Task MembershipChanged(MySqlConnection db, string serverId, string target, Events events, Voice voice)
    {
        await voice.RecheckServer(serverId);
        await events.Server(db, serverId, target);
    }

    private static Task<int> RemoveMember(MySqlConnection db, MySqlTransaction tx, string id, string target) =>
        db.ExecuteAsync("DELETE FROM server_members WHERE server_id=@id AND user_id=@target", new { id, target }, tx);

    private sealed record ServerForm(string? Name, string? Description, string? Visibility,
        string? IconUrl, string? BannerUrl, int? MemberLimit);
    private sealed record CategoryForm(string? Name, int? Position);
    private sealed record RoomForm(string? Name, string? Topic, string? RoomType, string? CategoryId,
        int? MinRoleId, int? Position, int? SlowmodeSeconds, int? MaxVoiceUsers, string? IconUrl, int? RetentionSeconds);
    private sealed record NotificationForm(string? Level);
    private sealed record NicknameForm(string? Nickname);
}
