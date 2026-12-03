using System.Security.Claims;
using System.Text.Json;
using Dapper;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.SignalR;
using MySqlConnector;

namespace Discort;

internal sealed class Presence
{
    private readonly Dictionary<string, Dictionary<string, Action>> _connections = new();
    private readonly object _gate = new();

    public bool Connected(string id, string connection, Action disconnect)
    {
        lock (_gate)
        {
            if (!_connections.TryGetValue(id, out var active))
                _connections[id] = active = new();
            active[connection] = disconnect;
            return active.Count == 1;
        }
    }

    public void AbortUser(string id)
    {
        Action[] connections;
        lock (_gate)
            connections = _connections.TryGetValue(id, out var active) ? active.Values.ToArray() : [];

        foreach (var disconnect in connections) disconnect();
    }

    public bool Disconnected(string id, string connection)
    {
        lock (_gate)
        {
            if (!_connections.TryGetValue(id, out var active) || !active.Remove(connection) || active.Count > 0)
                return false;
            _connections.Remove(id);
            return true;
        }
    }

    public IDictionary<string, object?> Apply(IDictionary<string, object?> row)
    {
        lock (_gate)
        {
            if (!_connections.ContainsKey((string)row["id"]!)) row["status"] = "offline";
        }
        return row;
    }
}

internal sealed class Events(IHubContext<ChatHub> hub)
{
    public Task For(IEnumerable<string> recipients, string kind, string? serverId = null,
        string? roomId = null, string[]? users = null)
    {
        var ids = recipients.Distinct().ToArray();
        return ids.Length == 0 ? Task.CompletedTask :
            hub.Clients.Users(ids).SendAsync("Changed", new { kind, serverId, roomId, users });
    }

    public async Task Server(MySqlConnection db, string serverId, string? extra = null)
    {
        var members = await db.QueryAsync<string>("SELECT user_id FROM server_members WHERE server_id=@serverId",
            new { serverId });
        await For(extra is null ? members : members.Append(extra), "server", serverId: serverId);
    }

    public async Task Room(MySqlConnection db, string serverId, string roomId, string kind = "room")
    {
        var members = await db.QueryAsync<string>("""
            SELECT sm.user_id FROM server_members sm JOIN rooms r ON r.server_id=sm.server_id
            WHERE sm.server_id=@serverId AND r.id=@roomId AND sm.role_id<=r.min_role_id
            """, new { serverId, roomId });
        await For(members, kind, serverId, roomId);
    }

    public async Task Profile(MySqlConnection db, string user)
    {
        var related = await db.QueryAsync<string>("""
            SELECT sm.user_id FROM server_members me JOIN server_members sm ON me.server_id=sm.server_id
            WHERE me.user_id=@user
            UNION
            SELECT IF(user_low_id=@user,user_high_id,user_low_id) FROM friendships
            WHERE status='accepted' AND (user_low_id=@user OR user_high_id=@user)
            """, new { user });
        await For(related.Append(user), "profile", users: [user]);
    }
}

[Authorize]
internal sealed class ChatHub(Store store, Presence presence, Events events, Voice voice) : Hub
{
    private string Me => Context.User!.Me();

    public override async Task OnConnectedAsync()
    {
        var first = presence.Connected(Me, Context.ConnectionId, Context.Abort);
        await using var db = await store.Open();
        var account = await Accounts.Session(db, Me);
        if (account is null || !account.AllowsSession(Context.User!.FindFirstValue(Web.SessionStampClaim)))
        {
            Context.Abort();
            return;
        }
        if (first) await events.Profile(db, Me);
        await base.OnConnectedAsync();
    }

    public override async Task OnDisconnectedAsync(Exception? exception)
    {
        await voice.Leave(Context.ConnectionId);
        if (presence.Disconnected(Me, Context.ConnectionId))
        {
            await using var db = await store.Open();
            await db.ExecuteAsync("UPDATE users SET last_seen_at=CURRENT_TIMESTAMP WHERE id=@id", new { id = Me });
            await events.Profile(db, Me);
        }
        await base.OnDisconnectedAsync(exception);
    }

    public async Task<VoiceJoined> JoinVoice(string roomId)
    {
        try
        {
            return await voice.Join(Web.Id(roomId), Me, Context.ConnectionId,
                Context.User!.FindFirstValue(Web.SessionStampClaim));
        }
        catch (ApiError error)
        {
            throw new HubException(error.Message);
        }
    }

    public Task LeaveVoice() => voice.Leave(Context.ConnectionId);

    public Task VoiceSignal(string target, string kind, JsonElement data) =>
        voice.Signal(Context.ConnectionId, target, kind, data);

    public Task VoiceMute(bool muted) => voice.Mute(Context.ConnectionId, muted);
}

internal sealed record VoicePeer(string Id, string UserId, string Name, bool Muted);
internal sealed record VoiceJoined(string ConnectionId, VoicePeer[] Peers);
internal sealed record VoiceParticipant(string UserId, bool Muted);

internal sealed class Voice(Store store, IHubContext<ChatHub> hub, Events events)
{
    private readonly SemaphoreSlim _gate = new(1);
    private readonly Dictionary<string, VoiceSession> _active = new();

    public async Task<Dictionary<string, VoiceParticipant[]>> Participants(string serverId)
    {
        await _gate.WaitAsync();
        try
        {
            return _active.Values.Where(session => session.ServerId == serverId)
                .GroupBy(session => session.RoomId)
                .ToDictionary(room => room.Key, room => room
                    .Select(session => new VoiceParticipant(session.UserId, session.Muted)).ToArray());
        }
        finally { _gate.Release(); }
    }

    public async Task<VoiceJoined> Join(string roomId, string userId, string connectionId, string? stamp)
    {
        await _gate.WaitAsync();
        try
        {
            await using var db = await store.Open();
            var details = await Accounts.Session(db, userId);
            if (details is null || !details.AllowsSession(stamp))
                throw new ApiError(401, "Войдите заново, чтобы подключиться к голосу.");
            var room = await Allowed(db, roomId, userId);
            var alreadyHere = _active.TryGetValue(connectionId, out var current) && current.RoomId == roomId;
            var peers = InRoom(roomId).Where(session => session.ConnectionId != connectionId).ToArray();
            if (peers.Any(session => session.UserId == userId))
                throw new ApiError(409, "Этот голосовой канал уже открыт в другой вкладке.");
            if (peers.Length >= Math.Min(room.MaxVoiceUsers ?? 8, 8))
                throw new ApiError(409, "Голосовой канал заполнен.");
            if (!alreadyHere)
            {
                await Remove(connectionId);
                _active[connectionId] = new VoiceSession(room.Id, room.ServerId, userId, connectionId, details.DisplayName);
                await Roster(room.ServerId, roomId);
            }
            return new VoiceJoined(connectionId, peers.Select(session => session.Peer()).ToArray());
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task Leave(string connectionId)
    {
        await _gate.WaitAsync();
        try { await Remove(connectionId); }
        finally { _gate.Release(); }
    }

    public async Task Signal(string from, string target, string kind, JsonElement data)
    {
        if (kind is not ("offer" or "answer" or "candidate") || data.ValueKind != JsonValueKind.Object)
            throw new HubException("Некорректные данные голосового подключения.");
        await _gate.WaitAsync();
        try
        {
            if (from != target && _active.TryGetValue(from, out var sender) &&
                _active.TryGetValue(target, out var receiver) && sender.RoomId == receiver.RoomId)
                await hub.Clients.Client(target).SendAsync("VoiceSignal", sender.RoomId, from, kind, data);
        }
        finally { _gate.Release(); }
    }

    public async Task Mute(string connectionId, bool muted)
    {
        await _gate.WaitAsync();
        try
        {
            if (_active.TryGetValue(connectionId, out var session) && session.Muted != muted)
            {
                session.Muted = muted;
                await Roster(session.ServerId, session.RoomId);
            }
        }
        finally { _gate.Release(); }
    }

    public async Task RecheckServer(string serverId)
    {
        await _gate.WaitAsync();
        try
        {
            var sessions = _active.Values.Where(session => session.ServerId == serverId).ToArray();
            if (sessions.Length == 0) return;
            await using var db = await store.Open();
            foreach (var session in sessions)
            {
                try { _ = await Allowed(db, session.RoomId, session.UserId); }
                catch (ApiError) { await Remove(session.ConnectionId, "Доступ к голосовому каналу изменился."); }
            }
            foreach (var roomId in sessions.Select(session => session.RoomId).Distinct())
            {
                var remaining = InRoom(roomId).ToArray();
                if (remaining.Length == 0) continue;
                var room = await Permissions.Room(db, roomId, remaining[0].UserId);
                foreach (var extra in remaining.Skip(Math.Min(room.MaxVoiceUsers ?? 8, 8)))
                    await Remove(extra.ConnectionId, "Лимит участников голосового канала изменился.");
            }
        }
        finally { _gate.Release(); }
    }

    public async Task RemoveUser(string userId, string reason = "Сессия аккаунта обновилась. Подключитесь заново.")
    {
        await _gate.WaitAsync();
        try
        {
            foreach (var session in _active.Values.Where(session => session.UserId == userId).ToArray())
                await Remove(session.ConnectionId, reason);
        }
        finally { _gate.Release(); }
    }

    private async Task Remove(string connectionId, string? reason = null)
    {
        if (!_active.Remove(connectionId, out var session)) return;
        if (reason is not null)
            await hub.Clients.Client(connectionId).SendAsync("VoiceRemoved", session.RoomId, reason);
        await Roster(session.ServerId, session.RoomId);
    }

    private IEnumerable<VoiceSession> InRoom(string roomId) => _active.Values.Where(session => session.RoomId == roomId);

    private async Task Roster(string serverId, string roomId)
    {
        var peers = InRoom(roomId).Select(session => session.Peer()).ToArray();
        if (peers.Length > 0)
            await hub.Clients.Clients(peers.Select(peer => peer.Id).ToArray()).SendAsync("VoiceRoster", roomId, peers);
        await using var db = await store.Open();
        await events.Room(db, serverId, roomId, "voice");
    }

    private static async Task<RoomAccess> Allowed(MySqlConnection db, string roomId, string userId)
    {
        var room = await Permissions.Room(db, roomId, userId);
        if (room.RoomType != "voice") throw new ApiError(400, "Выберите голосовой канал.");
        if ((await Permissions.Member(db, room.ServerId, userId)).Muted)
            throw new ApiError(403, "На сервере у вас действует мут.");
        return room;
    }

    private sealed class VoiceSession(string roomId, string serverId, string userId, string connectionId, string name)
    {
        public string RoomId { get; } = roomId;
        public string ServerId { get; } = serverId;
        public string UserId { get; } = userId;
        public string ConnectionId { get; } = connectionId;
        public bool Muted { get; set; }
        public VoicePeer Peer() => new(ConnectionId, UserId, name, Muted);
    }

}
