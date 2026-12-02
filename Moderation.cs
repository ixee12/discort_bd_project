using System.Security.Claims;
using System.Security.Cryptography;
using Dapper;
using MySqlConnector;
using static Discort.Web;

namespace Discort;

internal static partial class Communities
{
    private static async Task<IResult> ListInvites(string server, ClaimsPrincipal user, Store store)
    {
        var id = Id(server);
        var me = user.Me();
        await using var db = await store.Open();
        var access = await Permissions.Member(db, id, me);
        if (!access.CanInvite) throw Denied();
        return Results.Ok(await db.QueryAsync("""
            SELECT i.id,i.code,i.max_uses,i.uses_count,i.expires_at,i.is_active,i.created_at,
                   i.created_by,u.display_name,
                   i.is_active AND (i.expires_at IS NULL OR i.expires_at>CURRENT_TIMESTAMP)
                       AND (i.max_uses IS NULL OR i.uses_count<i.max_uses) AS available
            FROM server_invites i LEFT JOIN users u ON u.id=i.created_by
            WHERE i.server_id=@id AND (i.created_by=@me OR @manage)
            ORDER BY i.created_at DESC,i.id LIMIT 100
            """, new { id, me, manage = access.CanManageServer }));
    }

    private static async Task<IResult> CreateInvite(string server, InviteForm form, ClaimsPrincipal user, Store store)
    {
        var serverId = Id(server);
        var me = user.Me();
        var id = Id();
        var code = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(12));
        int? limit = form.MaxUses is int uses ? Range(uses, 1, 10000, "Лимит активаций") : null;
        DateTime? expires = form.ExpiresInHours is int hours
            ? DateTime.UtcNow.AddHours(Range(hours, 1, 8760, "Срок в часах")) : null;
        await using var db = await store.Open();
        await db.SerializeServer(serverId, async tx =>
        {
            if (!(await Permissions.Member(db, serverId, me, tx)).CanInvite) throw Denied();
            return await db.ExecuteAsync("""
                INSERT INTO server_invites (id,server_id,created_by,code,max_uses,expires_at)
                VALUES (@id,@serverId,@me,@code,@limit,@expires)
                """, new { id, serverId, me, code, limit, expires }, tx);
        });
        return Results.Ok(new { id, code });
    }

    private static async Task<IResult> CancelInvite(string server, string invite, ClaimsPrincipal user, Store store)
    {
        var serverId = Id(server);
        var id = Id(invite);
        var me = user.Me();
        await using var db = await store.Open();
        await db.SerializeServer(serverId, async tx =>
        {
            var access = await Permissions.Member(db, serverId, me, tx);
            if (!access.CanInvite) throw Denied();
            var changed = await db.ExecuteAsync("""
                UPDATE server_invites SET is_active=0 WHERE id=@id AND server_id=@serverId AND (created_by=@me OR @manage)
                """, new { id, serverId, me, manage = access.CanManageServer }, tx);
            return changed > 0 ? changed : throw Missing("Инвайт");
        });
        return Results.NoContent();
    }

    private static async Task<IResult> Redeem(RedeemForm form, ClaimsPrincipal user, Store store, Events events)
    {
        var code = Required(form.Code, 32, "Код приглашения");
        var me = user.Me();
        await using var db = await store.Open();
        var id = await db.QuerySingleOrDefaultAsync<string>("SELECT server_id FROM server_invites WHERE code=@code", new { code })
            ?? throw Missing("Инвайт");
        await db.SerializeServer(id, async tx =>
        {
            if (await db.ExecuteScalarAsync<int>("""
                SELECT EXISTS(SELECT 1 FROM server_members WHERE server_id=@id AND user_id=@me)
                """, new { id, me }, tx) != 0) return 0;
            var updated = await db.ExecuteAsync("""
                UPDATE server_invites SET uses_count=uses_count+1
                WHERE code=@code AND server_id=@id AND is_active=1 AND (max_uses IS NULL OR uses_count<max_uses)
                      AND (expires_at IS NULL OR expires_at>CURRENT_TIMESTAMP)
                """, new { code, id }, tx);
            if (updated == 0) throw new ApiError(409, "Приглашение истекло или больше недоступно.");
            return await Join(db, tx, id, me);
        });
        await events.Server(db, id);
        return Results.Ok(new { id });
    }

    private static async Task<IResult> SetRole(string server, string target, RoleForm form, ClaimsPrincipal user,
        Store store, Events events, Voice voice)
    {
        var id = Id(server);
        var targetId = Id(target);
        var me = user.Me();
        var role = Range(form.RoleId, 2, 4, "Роль");
        await using var db = await store.Open();
        await db.SerializeServer(id, async tx =>
        {
            var access = await ManageMember(db, tx, id, me, targetId, requireMembership: true, manageRoles: true);
            if (role <= access.RoleId) throw Denied();
            return await db.ExecuteAsync("UPDATE server_members SET role_id=@role WHERE server_id=@id AND user_id=@targetId",
                new { role, id, targetId }, tx);
        });
        await MembershipChanged(db, id, targetId, events, voice);
        return Results.NoContent();
    }

    private static async Task<IResult> SetMute(string server, string target, MuteForm form, ClaimsPrincipal user,
        Store store, Events events, Voice voice)
    {
        var id = Id(server);
        var targetId = Id(target);
        var me = user.Me();
        var muted = form.Muted;
        DateTime? until = muted && form.Minutes is int minutes
            ? DateTime.UtcNow.AddMinutes(Range(minutes, 1, 43200, "Длительность мута")) : null;
        await using var db = await store.Open();
        await db.SerializeServer(id, async tx =>
        {
            await ManageMember(db, tx, id, me, targetId, requireMembership: true);
            return await db.ExecuteAsync("""
                UPDATE server_members SET is_muted=@muted,muted_until=@until WHERE server_id=@id AND user_id=@targetId
                """, new { muted, until, id, targetId }, tx);
        });
        await MembershipChanged(db, id, targetId, events, voice);
        return Results.NoContent();
    }

    private static async Task<IResult> Kick(string server, string target, ClaimsPrincipal user,
        Store store, Events events, Voice voice)
    {
        var id = Id(server);
        var targetId = Id(target);
        var me = user.Me();
        await using var db = await store.Open();
        await db.SerializeServer(id, async tx =>
        {
            await ManageMember(db, tx, id, me, targetId, requireMembership: true);
            return await RemoveMember(db, tx, id, targetId);
        });
        await MembershipChanged(db, id, targetId, events, voice);
        return Results.NoContent();
    }

    private static async Task<IResult> ListBans(string server, ClaimsPrincipal user, Store store)
    {
        var id = Id(server);
        await using var db = await store.Open();
        if (!(await Permissions.Member(db, id, user.Me())).CanModerate) throw Denied();
        return Results.Ok(await db.QueryAsync("""
            SELECT b.user_id,b.reason,b.banned_at,b.expires_at,b.revoked_at,u.username,u.display_name,u.avatar_url,
                   actor.display_name banned_by_name,
                   b.revoked_at IS NULL AND (b.expires_at IS NULL OR b.expires_at>CURRENT_TIMESTAMP) AS active
            FROM server_bans b JOIN users u ON u.id=b.user_id JOIN users actor ON actor.id=b.banned_by
            WHERE b.server_id=@id ORDER BY active DESC,b.banned_at DESC LIMIT 200
            """, new { id }));
    }

    private static async Task<IResult> Ban(string server, string target, BanForm form, ClaimsPrincipal user,
        Store store, Events events, Voice voice)
    {
        var id = Id(server);
        var targetId = Id(target);
        var me = user.Me();
        var reason = Optional(form.Reason, 500, "Причина");
        DateTime? expires = form.Minutes is int duration
            ? DateTime.UtcNow.AddMinutes(Range(duration, 1, 525600, "Длительность бана")) : null;
        await using var db = await store.Open();
        await db.SerializeServer(id, async tx =>
        {
            var access = await ManageMember(db, tx, id, me, targetId, requireMembership: false);
            await CheckBanRank(db, tx, id, targetId, me, access);
            return await db.ExecuteAsync("""
                INSERT INTO server_bans (server_id,user_id,banned_by,reason,expires_at)
                VALUES (@id,@targetId,@me,@reason,@expires)
                ON DUPLICATE KEY UPDATE banned_by=@me, reason=@reason, expires_at=@expires,
                    banned_at=CURRENT_TIMESTAMP, revoked_at=NULL, revoked_by=NULL
                """, new { id, targetId, me, reason, expires }, tx);
        });
        await MembershipChanged(db, id, targetId, events, voice);
        return Results.NoContent();
    }

    private static async Task<IResult> RevokeBan(string server, string target, ClaimsPrincipal user, Store store, Events events)
    {
        var id = Id(server);
        var targetId = Id(target);
        var me = user.Me();
        await using var db = await store.Open();
        await db.SerializeServer(id, async tx =>
        {
            var access = await Permissions.Member(db, id, me, tx);
            if (!access.CanModerate) throw Denied();
            await CheckBanRank(db, tx, id, targetId, me, access);
            var updated = await db.ExecuteAsync("""
                UPDATE server_bans SET revoked_at=CURRENT_TIMESTAMP, revoked_by=@me
                WHERE server_id=@id AND user_id=@targetId AND revoked_at IS NULL
                      AND (expires_at IS NULL OR expires_at>CURRENT_TIMESTAMP)
                """, new { id, targetId, me }, tx);
            return updated > 0 ? updated : throw Missing("Бан");
        });
        await events.Server(db, id, targetId);
        return Results.NoContent();
    }

    private static async Task<Access> ManageMember(MySqlConnection db, MySqlTransaction tx, string id, string me,
        string targetId, bool requireMembership, bool manageRoles = false)
    {
        var access = await Permissions.Member(db, id, me, tx);
        if (targetId == me || (manageRoles ? !access.CanManageServer : !access.CanModerate)) throw Denied();
        var targetRole = await db.QuerySingleOrDefaultAsync<int?>("""
            SELECT sm.role_id FROM users u LEFT JOIN server_members sm ON sm.user_id=u.id AND sm.server_id=@id
            WHERE u.id=@targetId AND u.deleted_at IS NULL
            """, new { id, targetId }, tx);
        if (targetRole is int role && role <= access.RoleId) throw Denied();
        if (requireMembership && targetRole is null) throw Missing("Участник");
        if (!requireMembership && await db.QuerySingleOrDefaultAsync<string>(
            "SELECT id FROM users WHERE id=@targetId AND deleted_at IS NULL", new { targetId }, tx) is null)
            throw Missing("Пользователь");
        return access;
    }

    private static async Task CheckBanRank(MySqlConnection db, MySqlTransaction tx, string id, string targetId,
        string me, Access access)
    {
        var issuerRole = await db.QuerySingleOrDefaultAsync<int?>("""
            SELECT sm.role_id FROM server_bans b
            JOIN server_members sm ON sm.server_id=b.server_id AND sm.user_id=b.banned_by AND sm.user_id<>@me
            WHERE b.server_id=@id AND b.user_id=@targetId AND b.revoked_at IS NULL
                  AND (b.expires_at IS NULL OR b.expires_at>CURRENT_TIMESTAMP)
            """, new { id, targetId, me }, tx);
        if (issuerRole is int rank && rank <= access.RoleId) throw Denied();
    }

    private sealed record InviteForm(int? MaxUses, int? ExpiresInHours);
    private sealed record RedeemForm(string? Code);
    private sealed record RoleForm(int RoleId);
    private sealed record MuteForm(bool Muted, int? Minutes);
    private sealed record BanForm(string? Reason, int? Minutes);
}
