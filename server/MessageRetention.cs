using Dapper;

namespace Discort;

internal sealed class MessageRetention(Store store, Events events, ILogger<MessageRetention> logger) : BackgroundService
{
    private const int BatchSize = 256;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
        do
        {
            try { await ExpireMessages(stoppingToken); }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception error) { logger.LogError(error, "Could not expire messages."); }
        } while (await timer.WaitForNextTickAsync(stoppingToken));
    }

    private async Task ExpireMessages(CancellationToken cancellation)
    {
        await using var db = await store.Open();
        await using var tx = await db.BeginTransactionAsync(cancellation);
        CommandDefinition Query(string sql, object? args = null) =>
            new(sql, args, tx, cancellationToken: cancellation);

        var channelMessages = (await db.QueryAsync<ChannelMessage>(Query("""
            SELECT id AS Id, room_id AS RoomId FROM messages
            WHERE deleted_at IS NULL AND expires_at <= CURRENT_TIMESTAMP(3)
            ORDER BY expires_at LIMIT @BatchSize FOR UPDATE SKIP LOCKED
            """, new { BatchSize }))).AsList();
        if (channelMessages.Count > 0)
            await db.ExecuteAsync(Query("""
                UPDATE messages SET deleted_at=CURRENT_TIMESTAMP(3),is_pinned=0 WHERE id IN @ids
                """, new { ids = channelMessages.Select(message => message.Id) }));

        var directMessages = (await db.QueryAsync<DirectMessage>(Query("""
            SELECT id AS Id, LEAST(sender_id,recipient_id) AS FirstUser, GREATEST(sender_id,recipient_id) AS SecondUser
            FROM direct_messages WHERE deleted_at IS NULL
              AND created_at <= TIMESTAMPADD(HOUR, -24, CURRENT_TIMESTAMP(3))
            ORDER BY created_at LIMIT @BatchSize FOR UPDATE SKIP LOCKED
            """, new { BatchSize }))).AsList();
        if (directMessages.Count > 0)
            await db.ExecuteAsync(Query("""
                UPDATE direct_messages SET deleted_at=CURRENT_TIMESTAMP(3) WHERE id IN @ids
                """, new { ids = directMessages.Select(message => message.Id) }));

        await tx.CommitAsync(cancellation);
        if (channelMessages.Count > 0)
        {
            var rooms = await db.QueryAsync<Channel>(new CommandDefinition("""
                SELECT id AS Id, server_id AS ServerId FROM rooms WHERE id IN @ids
                """, new { ids = channelMessages.Select(message => message.RoomId).Distinct() },
                cancellationToken: cancellation));
            foreach (var room in rooms)
                await events.Room(db, room.ServerId, room.Id);
        }
        foreach (var pair in directMessages.Select(message => (message.FirstUser, message.SecondUser)).Distinct())
        {
            string[] users = [pair.FirstUser, pair.SecondUser];
            await events.For(users, "direct", users: users);
        }
    }

    private sealed record ChannelMessage(string Id, string RoomId);
    private sealed record DirectMessage(string Id, string FirstUser, string SecondUser);
    private sealed record Channel(string Id, string ServerId);
}
