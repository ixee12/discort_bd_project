using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using Dapper;
using MySqlConnector;

namespace Discort;

internal sealed class Store(string connectionString)
{
    private readonly string _connectionString = new MySqlConnectionStringBuilder(connectionString)
    {
        DateTimeKind = MySqlDateTimeKind.Utc,
        GuidFormat = MySqlGuidFormat.None,
        DefaultCommandTimeout = 15
    }.ConnectionString;

    public async Task<MySqlConnection> Open()
    {
        var connection = new MySqlConnection(_connectionString);
        try
        {
            await connection.OpenAsync();
            await connection.ExecuteAsync("SET time_zone = '+00:00'");
            return connection;
        }
        catch
        {
            await connection.DisposeAsync();
            throw;
        }
    }
}

internal sealed class ApiError(int status, string message) : Exception(message)
{
    public int Status { get; } = status;
}

internal static class Web
{
    public const string SessionStampClaim = "discort:session";
    public const string PlatformAdminClaim = "discort:platform-admin";
    public static string SessionStamp(string passwordHash, ulong revision = 0)
    {
        var stamp = revision == 0 ? passwordHash : FormattableString.Invariant($"{passwordHash}:{revision}");
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(stamp)));
    }

    public static string Me(this ClaimsPrincipal user) => user.FindFirstValue(ClaimTypes.NameIdentifier)!;
    public static string Id() => Guid.NewGuid().ToString();
    public static string Id(string? value) => Guid.TryParse(value, out var id)
        ? id.ToString() : throw new ApiError(400, "Неверный идентификатор.");

    public static string Required(string? value, int limit, string label)
    {
        var text = value?.Trim() ?? "";
        if (text.Length == 0 || text.Length > limit)
            throw new ApiError(400, $"{label}: от 1 до {limit} символов.");
        return text;
    }

    public static string? Optional(string? value, int limit, string label) =>
        string.IsNullOrWhiteSpace(value) ? null : Required(value, limit, label);

    public static int Range(int value, int min, int max, string label) => value >= min && value <= max
        ? value : throw new ApiError(400, $"{label}: от {min} до {max}.");

    public static string Choice(string? value, string label, params string[] choices) =>
        value is not null && choices.Contains(value) ? value : throw new ApiError(400, $"{label}: неизвестное значение.");

    public static ApiError Missing(string label) => new(404, $"{label} недоступен или удалён.");
    public static ApiError Denied() => new(403, "Для этого действия недостаточно прав.");

    public static async Task WriteError(HttpContext context, int status, string message)
    {
        context.Response.StatusCode = status;
        await context.Response.WriteAsJsonAsync(new { error = message });
    }

    public static async Task<T> SerializeServer<T>(this MySqlConnection db, string serverId,
        Func<MySqlTransaction, Task<T>> action)
    {
        await using var transaction = await db.BeginTransactionAsync();
        _ = await db.QuerySingleOrDefaultAsync<string>(
            "SELECT id FROM servers WHERE id=@serverId FOR UPDATE", new { serverId }, transaction)
            ?? throw Missing("Сервер");
        var result = await action(transaction);
        await transaction.CommitAsync();
        return result;
    }
}

internal sealed class Access
{
    public int RoleId { get; init; }
    public int Priority { get; init; }
    public bool CanManageServer { get; init; }
    public bool CanManageChannels { get; init; }
    public bool CanModerate { get; init; }
    public bool CanInvite { get; init; }
    public bool CanSendMessages { get; init; }
    public bool IsMuted { get; init; }
    public DateTime? MutedUntil { get; init; }
    public bool Muted => IsMuted && (MutedUntil is null || MutedUntil > DateTime.UtcNow);
}

internal sealed class RoomAccess
{
    public string Id { get; init; } = "";
    public string ServerId { get; init; } = "";
    public string RoomType { get; init; } = "";
    public int MinRoleId { get; init; }
    public int SlowmodeSeconds { get; init; }
    public int? MaxVoiceUsers { get; init; }
}

internal static class Permissions
{
    public static async Task<Access> Member(MySqlConnection db, string serverId, string userId,
        MySqlTransaction? tx = null) => await db.QuerySingleOrDefaultAsync<Access>("""
            SELECT r.id AS role_id, r.priority, r.can_manage_server, r.can_manage_channels,
                   r.can_moderate, r.can_invite, r.can_send_messages, sm.is_muted, sm.muted_until
            FROM server_members sm JOIN roles r ON r.id=sm.role_id
            JOIN users u ON u.id=sm.user_id AND u.deleted_at IS NULL
            WHERE sm.server_id=@serverId AND sm.user_id=@userId
            """, new { serverId, userId }, tx) ?? throw Web.Missing("Сервер");

    public static async Task<RoomAccess> Room(MySqlConnection db, string roomId, string userId,
        MySqlTransaction? tx = null) => await db.QuerySingleOrDefaultAsync<RoomAccess>("""
            SELECT r.id, r.server_id, r.room_type, r.min_role_id, r.slowmode_seconds, r.max_voice_users
            FROM rooms r JOIN server_members sm ON sm.server_id=r.server_id AND sm.role_id<=r.min_role_id
            JOIN users u ON u.id=sm.user_id AND u.deleted_at IS NULL
            WHERE r.id=@roomId AND sm.user_id=@userId
            """, new { roomId, userId }, tx) ?? throw Web.Missing("Канал");

    public static async Task<string> RoomServer(MySqlConnection db, string roomId) =>
        await db.QuerySingleOrDefaultAsync<string>("SELECT server_id FROM rooms WHERE id=@roomId", new { roomId })
            ?? throw Web.Missing("Канал");
}
