using System.Security.Claims;
using Dapper;
using MySqlConnector;
using static Discort.Web;

namespace Discort;

internal static class PlatformAdmin
{
    private const int PageSize = 40;

    public static void Map(RouteGroupBuilder api)
    {
        var admin = api.MapGroup("/admin").RequireAuthorization("platform-admin");
        admin.MapGet("/servers", ListServers);
        admin.MapPost("/servers/{server}/delete", DeleteServer);
        admin.MapGet("/users", ListUsers);
        admin.MapPut("/users/{target}/ban", Ban);
        admin.MapPut("/users/{target}/unban", Unban);
        admin.MapGet("/audit", ListAudit);
    }

    public static async Task SetRole(Store store, string username, bool grant)
    {
        var login = Required(username, 32, "Имя пользователя").ToLowerInvariant();
        await using var db = await store.Open();
        await using var tx = await db.BeginTransactionAsync();
        var id = await db.QuerySingleOrDefaultAsync<string>("""
            SELECT id FROM users WHERE username=@login AND deleted_at IS NULL FOR UPDATE
            """, new { login }, tx) ?? throw Missing("Пользователь");
        if (grant)
        {
            if ((await Accounts.Session(db, id, tx))?.Banned != false)
                throw new ApiError(409, "Сначала снимите блокировку аккаунта.");
            await db.ExecuteAsync("""
                INSERT INTO platform_admins (user_id) VALUES (@id) ON DUPLICATE KEY UPDATE user_id=@id
                """, new { id }, tx);
        }
        else await db.ExecuteAsync("DELETE FROM platform_admins WHERE user_id=@id", new { id }, tx);
        await tx.CommitAsync();
        Console.WriteLine(grant ? $"Назначен администратор Discort: @{login}" : $"Права администратора Discort сняты: @{login}");
    }

    private static async Task<IResult> ListServers(string? q, int? page, Store store)
    {
        var search = Optional(q, 100, "Поиск") ?? "";
        await using var db = await store.Open();
        var rows = await db.QueryAsync("""
            SELECT s.id,s.name,s.icon_url,s.visibility,s.created_at,u.username AS owner_username,
                   (SELECT COUNT(*) FROM server_members sm WHERE sm.server_id=s.id) AS member_count
            FROM servers s JOIN users u ON u.id=s.owner_id
            WHERE @search='' OR LOCATE(@search,s.name)>0 OR s.id=@search OR u.username=@search
            ORDER BY s.created_at DESC,s.id DESC LIMIT @limit OFFSET @offset
            """, new { search, limit = PageSize + 1, offset = Offset(page) });
        return Page(rows);
    }

    private static async Task<IResult> ListUsers(string? q, int? page, Store store)
    {
        var search = Optional(q, 100, "Поиск") ?? "";
        await using var db = await store.Open();
        var rows = await db.QueryAsync("""
            SELECT u.id,u.username,u.display_name,u.avatar_url,u.created_at,b.reason,b.expires_at,
                   b.user_id IS NOT NULL AND b.revoked_at IS NULL
                       AND (b.expires_at IS NULL OR b.expires_at>CURRENT_TIMESTAMP) AS banned,
                   a.user_id IS NOT NULL AS platform_admin
            FROM users u LEFT JOIN platform_bans b ON b.user_id=u.id
            LEFT JOIN platform_admins a ON a.user_id=u.id
            WHERE u.deleted_at IS NULL AND (@search='' OR LOCATE(@search,u.username)>0 OR
                  LOCATE(@search,u.display_name)>0 OR u.id=@search)
            ORDER BY u.created_at DESC,u.id DESC LIMIT @limit OFFSET @offset
            """, new { search, limit = PageSize + 1, offset = Offset(page) });
        return Page(rows);
    }

    private static async Task<IResult> ListAudit(int? page, Store store)
    {
        await using var db = await store.Open();
        var rows = await db.QueryAsync("""
            SELECT e.id,e.action,e.target_id,e.target_name,e.reason,e.created_at,u.username AS actor_username
            FROM platform_audit e JOIN users u ON u.id=e.actor_id
            ORDER BY e.created_at DESC,e.id DESC LIMIT @limit OFFSET @offset
            """, new { limit = PageSize + 1, offset = Offset(page) });
        return Page(rows);
    }

    private static async Task<IResult> DeleteServer(string server, ReasonForm form, ClaimsPrincipal user,
        Store store, Events events, Voice voice)
    {
        var id = Id(server);
        var actor = user.Me();
        var reason = Required(form.Reason, 500, "Причина удаления");
        await using var db = await store.Open();
        var impacted = await db.SerializeServer(id, async tx =>
        {
            await RequireAdmin(db, tx, actor);
            var name = await db.QuerySingleAsync<string>("SELECT name FROM servers WHERE id=@id", new { id }, tx);
            var users = await Communities.DeleteServerRows(db, tx, id);
            await Audit(db, tx, actor, "server_delete", id, name, reason);
            return users;
        });
        await voice.RecheckServer(id);
        await events.For(impacted, "server", serverId: id);
        return Results.NoContent();
    }

    private static async Task<IResult> Ban(string target, BanForm form, ClaimsPrincipal user,
        Store store, Presence presence, Voice voice, Events events)
    {
        var id = Id(target);
        var actor = user.Me();
        var reason = Required(form.Reason, 500, "Причина блокировки");
        DateTime? expires = form.Hours is int hours
            ? DateTime.UtcNow.AddHours(Range(hours, 1, 8760, "Срок блокировки в часах")) : null;
        await using var db = await store.Open();
        await using var tx = await db.BeginTransactionAsync();
        await RequireAdmin(db, tx, actor);
        var account = await ManageAccount(db, tx, actor, id);
        if (account.Banned) throw new ApiError(409, "Аккаунт уже заблокирован.");
        await db.ExecuteAsync("""
            INSERT INTO platform_bans (user_id,banned_by,reason,expires_at)
            VALUES (@id,@actor,@reason,@expires)
            ON DUPLICATE KEY UPDATE banned_by=@actor,reason=@reason,expires_at=@expires,
                banned_at=CURRENT_TIMESTAMP,revoked_at=NULL,revision=revision+1
            """, new { id, actor, reason, expires }, tx);
        await Audit(db, tx, actor, "account_ban", id, account.Username, reason);
        await tx.CommitAsync();
        try
        {
            await voice.RemoveUser(id, "Аккаунт заблокирован в Discort.");
            await events.For([id], "account_banned");
        }
        finally { presence.AbortUser(id); }
        return Results.NoContent();
    }

    private static async Task<IResult> Unban(string target, ReasonForm form, ClaimsPrincipal user, Store store)
    {
        var id = Id(target);
        var actor = user.Me();
        var reason = Required(form.Reason, 500, "Причина снятия блокировки");
        await using var db = await store.Open();
        await using var tx = await db.BeginTransactionAsync();
        await RequireAdmin(db, tx, actor);
        var account = await ManageAccount(db, tx, actor, id);
        var changed = await db.ExecuteAsync("""
            UPDATE platform_bans SET revoked_at=CURRENT_TIMESTAMP
            WHERE user_id=@id AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>CURRENT_TIMESTAMP)
            """, new { id }, tx);
        if (changed == 0) throw new ApiError(409, "Активная блокировка отсутствует.");
        await Audit(db, tx, actor, "account_unban", id, account.Username, reason);
        await tx.CommitAsync();
        return Results.NoContent();
    }

    private static async Task<Accounts.Account> ManageAccount(MySqlConnection db, MySqlTransaction tx,
        string actor, string id)
    {
        if (id == actor) throw Denied();
        if (await db.QuerySingleOrDefaultAsync<string>("""
                SELECT id FROM users WHERE id=@id AND deleted_at IS NULL FOR UPDATE
                """, new { id }, tx) is null) throw Missing("Пользователь");
        var account = (await Accounts.Session(db, id, tx))!;
        if (account.PlatformAdmin) throw Denied();
        return account;
    }

    private static async Task RequireAdmin(MySqlConnection db, MySqlTransaction tx, string actor)
    {
        if (await db.QuerySingleOrDefaultAsync<string>("SELECT user_id FROM platform_admins WHERE user_id=@actor FOR UPDATE",
                new { actor }, tx) is null) throw Denied();
    }

    private static Task<int> Audit(MySqlConnection db, MySqlTransaction tx, string actor, string action,
        string target, string name, string reason) => db.ExecuteAsync("""
            INSERT INTO platform_audit (id,actor_id,action,target_id,target_name,reason)
            VALUES (@id,@actor,@action,@target,@name,@reason)
            """, new { id = Id(), actor, action, target, name, reason }, tx);

    private static int Offset(int? page) => (Range(page ?? 1, 1, 10000, "Страница") - 1) * PageSize;
    private static IResult Page(IEnumerable<dynamic> rows)
    {
        var items = rows.ToArray();
        return Results.Ok(new { items = items.Take(PageSize), has_more = items.Length > PageSize });
    }

    private sealed record ReasonForm(string? Reason);
    private sealed record BanForm(string? Reason, int? Hours);
}
