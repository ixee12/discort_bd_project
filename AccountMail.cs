using System.Net;
using System.Net.Mail;
using System.Security.Claims;
using System.Security.Cryptography;
using Dapper;
using Microsoft.AspNetCore.Identity;
using static Discort.Web;

namespace Discort;

internal sealed class AccountMail
{
    private readonly string? _host;
    private readonly string? _from;
    private readonly string? _user;
    private readonly string? _password;
    private readonly string? _origin;
    private readonly string? _outbox;
    private readonly int _port;
    private readonly bool _ssl;

    public AccountMail(IConfiguration config, string dataPath)
    {
        var mail = config.GetSection("Discort:Mail");
        _host = mail["Host"];
        _from = mail["From"];
        _user = mail["Username"];
        _password = mail["Password"];
        _port = mail.GetValue("Port", 587);
        _ssl = mail.GetValue("EnableSsl", true);
        if (Uri.TryCreate(config["Discort:PublicOrigin"], UriKind.Absolute, out var origin) &&
            (origin.Scheme == "https" || (origin.Scheme == "http" && origin.IsLoopback)))
        {
            _origin = origin.GetLeftPart(UriPartial.Authority);
            if (origin.IsLoopback && mail.GetValue<bool>("LocalOutbox"))
                _outbox = Directory.CreateDirectory(Path.Combine(dataPath, "outbox")).FullName;
        }
    }

    public bool Enabled => _origin is not null && (_outbox is not null ||
        (!string.IsNullOrWhiteSpace(_host) && MailAddress.TryCreate(_from, out _)));

    public static async Task<IResult> SendVerification(ClaimsPrincipal user, Store store, AccountMail mail)
    {
        mail.EnsureEnabled();
        var id = user.Me();
        await using var db = await store.Open();
        var email = await db.QuerySingleOrDefaultAsync<string>("""
            SELECT email FROM users WHERE id=@id AND email_verified=0 AND deleted_at IS NULL
            """, new { id });
        if (email is not null)
            await mail.Issue(store, id, email, "verify");
        return Results.NoContent();
    }

    public static async Task<IResult> Forgot(EmailForm form, Store store, AccountMail mail)
    {
        mail.EnsureEnabled();
        var email = Required(form.Email, 255, "Почта").ToLowerInvariant();
        await using var db = await store.Open();
        var id = await db.QuerySingleOrDefaultAsync<string>(
            "SELECT id FROM users WHERE email=@email AND deleted_at IS NULL AND email_verified=1", new { email });
        if (id is not null) await mail.Issue(store, id, email, "reset");
        return Results.NoContent();
    }

    public static async Task<IResult> Verify(TokenForm form, Store store)
    {
        await Consume(store, form.Token, "verify", (db, tx, account) =>
            db.ExecuteAsync("UPDATE users SET email_verified=1 WHERE id=@id", new { account.Id }, tx));
        return Results.NoContent();
    }

    public static async Task<IResult> Reset(ResetForm form, Store store, Voice voice, IPasswordHasher<string> hasher)
    {
        var password = Accounts.Password(form.Password);
        var accountId = await Consume(store, form.Token, "reset", (db, tx, account) =>
            db.ExecuteAsync("UPDATE users SET password_hash=@hash WHERE id=@id",
                new { account.Id, hash = hasher.HashPassword(account.Username, password) }, tx));
        await voice.RemoveUser(accountId);
        return Results.NoContent();
    }

    private async Task Issue(Store store, string id, string email, string kind)
    {
        var bytes = RandomNumberGenerator.GetBytes(32);
        var token = Convert.ToHexStringLower(bytes);
        var hash = Convert.ToHexString(SHA256.HashData(bytes));
        var expires = DateTime.UtcNow.AddMinutes(kind == "verify" ? 60 : 30);
        await using var db = await store.Open();
        await db.ExecuteAsync("""
            INSERT INTO account_tokens (user_id,kind,token_hash,expires_at) VALUES (@id,@kind,@hash,@expires)
            ON DUPLICATE KEY UPDATE token_hash=@hash,expires_at=@expires
            """, new { id, kind, hash, expires });
        var subject = kind == "verify" ? "Подтверждение почты Discort" : "Сброс пароля Discort";
        var link = $"{_origin}/#/{kind}/{token}";
        if (_outbox is not null)
        {
            await File.WriteAllTextAsync(Path.Combine(_outbox, $"{Guid.NewGuid():N}.txt"), $"{email}\n{subject}\n{link}\n");
            return;
        }
        try
        {
            using var smtp = new SmtpClient(_host!, _port) { EnableSsl = _ssl, Timeout = 10000 };
            if (!string.IsNullOrWhiteSpace(_user)) smtp.Credentials = new NetworkCredential(_user, _password);
            using var message = new MailMessage(_from!, email, subject,
                $"Откройте ссылку: {link}\nЕсли запрос сделали не вы, проигнорируйте это письмо.");
            await smtp.SendMailAsync(message).WaitAsync(TimeSpan.FromSeconds(12));
        }
        catch (Exception error) when (error is SmtpException or TimeoutException)
        {
            throw new ApiError(503, "Не удалось доставить письмо. Повторите позже.");
        }
    }

    private static async Task<string> Consume(Store store, string? token, string kind,
        Func<MySqlConnector.MySqlConnection, MySqlConnector.MySqlTransaction, MailAccount, Task<int>> action)
    {
        static ApiError Invalid() => new(400, "Ссылка недействительна или истекла. Запросите новую.");
        if (token is not { Length: 64 } || !token.All(Uri.IsHexDigit)) throw Invalid();
        var hash = Convert.ToHexString(SHA256.HashData(Convert.FromHexString(token)));
        await using var db = await store.Open();
        var id = await db.QuerySingleOrDefaultAsync<string>("""
            SELECT user_id FROM account_tokens WHERE token_hash=@hash AND kind=@kind AND expires_at>CURRENT_TIMESTAMP
            """, new { hash, kind }) ?? throw Invalid();
        await using var tx = await db.BeginTransactionAsync();
        var account = await db.QuerySingleOrDefaultAsync<MailAccount>("""
            SELECT id,username FROM users WHERE id=@id AND deleted_at IS NULL FOR UPDATE
            """, new { id }, tx) ?? throw Invalid();
        var consumed = await db.ExecuteAsync("""
            DELETE FROM account_tokens WHERE user_id=@id AND kind=@kind AND token_hash=@hash AND expires_at>CURRENT_TIMESTAMP
            """, new { id, kind, hash }, tx);
        if (consumed == 0) throw Invalid();
        await action(db, tx, account);
        await tx.CommitAsync();
        return id;
    }

    private void EnsureEnabled()
    {
        if (!Enabled) throw new ApiError(503, "Почтовая служба Discort ещё не настроена.");
    }

    private sealed class MailAccount
    {
        public string Id { get; init; } = "";
        public string Username { get; init; } = "";
    }
    internal sealed record EmailForm(string? Email);
    internal sealed record TokenForm(string? Token);
    internal sealed record ResetForm(string? Token, string? Password);
}
