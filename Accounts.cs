using System.Net.Mail;
using System.Security.Claims;
using System.Text.RegularExpressions;
using Dapper;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Identity;
using MySqlConnector;
using static Discort.Web;

namespace Discort;

internal static partial class Accounts
{
    private const string ProfileSelect = """
        SELECT u.id,u.username,u.display_name,u.email,u.avatar_url,u.banner_url,u.bio,
               u.status,u.email_verified,u.last_seen_at,
               EXISTS(SELECT 1 FROM platform_admins a WHERE a.user_id=u.id) AS platform_admin
        FROM users u WHERE u.id=@id AND u.deleted_at IS NULL
        """;

    private const string SessionSelect = """
        SELECT u.id,u.username,u.display_name,u.password_hash,COALESCE(b.revision,0) AS session_revision,
               b.user_id IS NOT NULL AND b.revoked_at IS NULL
                   AND (b.expires_at IS NULL OR b.expires_at>CURRENT_TIMESTAMP) AS banned,
               EXISTS(SELECT 1 FROM platform_admins a WHERE a.user_id=u.id) AS platform_admin
        FROM users u LEFT JOIN platform_bans b ON b.user_id=u.id
        """;

    internal static Task<Account?> Session(MySqlConnection db, string? id, MySqlTransaction? tx = null) =>
        db.QuerySingleOrDefaultAsync<Account>(SessionSelect + " WHERE u.id=@id AND u.deleted_at IS NULL", new { id }, tx);

    public static void Map(WebApplication app)
    {
        var auth = app.MapGroup("/api/auth");
        auth.MapPost("/register", Register).RequireRateLimiting("auth");
        auth.MapPost("/login", Login).RequireRateLimiting("auth");
        auth.MapPost("/email/send", AccountMail.SendVerification).RequireAuthorization().RequireRateLimiting("auth");
        auth.MapPost("/email/verify", AccountMail.Verify).RequireRateLimiting("auth");
        auth.MapPost("/forgot", AccountMail.Forgot).RequireRateLimiting("auth");
        auth.MapPost("/reset", AccountMail.Reset).RequireRateLimiting("auth");
        auth.MapGet("/capabilities", (AccountMail mail) => Results.Ok(new { email = mail.Enabled }));
        auth.MapPost("/logout", async (HttpContext context) =>
        {
            await context.SignOutAsync();
            return Results.NoContent();
        }).RequireAuthorization();
        var profile = app.MapGroup("/api").RequireAuthorization();
        profile.MapGet("/me", async (ClaimsPrincipal user, Store store) =>
        {
            await using var db = await store.Open();
            return Results.Ok(await db.QuerySingleAsync(ProfileSelect, new { id = user.Me() }));
        });
        profile.MapPut("/me", Edit);
        profile.MapPut("/me/password", ChangePassword).RequireRateLimiting("auth");
        profile.MapPut("/me/subscription/cancel", CancelSubscription);
        profile.MapPost("/images", UploadImage);
        app.MapGet("/api/images/{id}", GetImage);
    }

    private static async Task<IResult> Register(RegisterForm form, HttpContext context,
        Store store, IPasswordHasher<string> hasher)
    {
        var username = Required(form.Username, 32, "Имя пользователя").ToLowerInvariant();
        if (!Username().IsMatch(username))
            throw new ApiError(400, "Имя пользователя: от 3 до 32 латинских букв, цифр или символов _ . -");
        var email = Required(form.Email, 255, "Почта").ToLowerInvariant();
        if (!MailAddress.TryCreate(email, out var parsed) || parsed.Address != email)
            throw new ApiError(400, "Введите корректный адрес почты.");
        var displayName = Required(form.DisplayName ?? username, 64, "Отображаемое имя");
        var password = Password(form.Password);
        var hash = hasher.HashPassword(username, password);
        var id = Id();
        await using var db = await store.Open();
        await using var tx = await db.BeginTransactionAsync();
        try
        {
            await db.ExecuteAsync("""
                INSERT INTO users (id, username, display_name, email, password_hash, status)
                VALUES (@id, @username, @displayName, @email, @hash, 'online')
                """, new { id, username, displayName, email, hash }, tx);
        }
        catch (MySqlException error) when (error.Number == 1062)
        {
            throw new ApiError(409, "Имя пользователя или почта уже заняты.");
        }

        await db.ExecuteAsync("INSERT INTO subscriptions (id, user_id) VALUES (@plan, @id)",
            new { id, plan = Id() }, tx);
        await tx.CommitAsync();
        await SignIn(context, id, username, hash);
        return Results.Ok(await db.QuerySingleAsync(ProfileSelect, new { id }));
    }

    private static async Task<IResult> Login(LoginForm form, HttpContext context,
        Store store, IPasswordHasher<string> hasher)
    {
        var login = Required(form.Login, 255, "Логин").ToLowerInvariant();
        var password = form.Password;
        if (string.IsNullOrEmpty(password) || password.Length > 128)
            throw new ApiError(401, "Неверный логин или пароль.");
        await using var db = await store.Open();
        var account = await db.QuerySingleOrDefaultAsync<Account>(SessionSelect +
            " WHERE u.deleted_at IS NULL AND (u.username=@login OR u.email=@login)", new { login });
        if (account is null)
        {
            _ = hasher.HashPassword(login, password);
            throw new ApiError(401, "Неверный логин или пароль.");
        }
        var check = hasher.VerifyHashedPassword(account.Username, account.PasswordHash, password);
        if (check == PasswordVerificationResult.Failed)
            throw new ApiError(401, "Неверный логин или пароль.");
        if (account.Banned)
            throw new ApiError(403, "Аккаунт заблокирован в Discort.");
        var id = account.Id;
        var hash = account.PasswordHash;
        if (check == PasswordVerificationResult.SuccessRehashNeeded)
        {
            hash = hasher.HashPassword(account.Username, password);
            var updated = await db.ExecuteAsync(
                "UPDATE users SET password_hash=@hash WHERE id=@id AND password_hash=@old",
                new { id, hash, old = account.PasswordHash });
            if (updated == 0) throw new ApiError(401, "Войдите повторно.");
        }
        await SignIn(context, id, account.Username, hash, account.SessionRevision);
        return Results.Ok(await db.QuerySingleAsync(ProfileSelect, new { id }));
    }

    private static async Task<IResult> Edit(EditProfile form, ClaimsPrincipal user, Store store, Events events)
    {
        var id = user.Me();
        var displayName = Required(form.DisplayName, 64, "Отображаемое имя");
        var bio = Optional(form.Bio, 500, "О себе");
        var status = Choice(form.Status, "Статус", "online", "idle", "dnd", "offline");
        var avatar = Uploads.ImageUrl(form.AvatarUrl);
        var banner = Uploads.ImageUrl(form.BannerUrl);
        await using var db = await store.Open();
        await db.ExecuteAsync("""
            UPDATE users SET display_name=@displayName, bio=@bio, status=@status,
                   avatar_url=@avatar, banner_url=@banner WHERE id=@id
            """, new { id, displayName, bio, status, avatar, banner });
        await events.Profile(db, id);
        return Results.Ok(await db.QuerySingleAsync(ProfileSelect, new { id }));
    }

    private static async Task<IResult> ChangePassword(ChangePasswordForm form, HttpContext context,
        Store store, IPasswordHasher<string> hasher, Voice voice)
    {
        var id = context.User.Me();
        var replacement = Password(form.NewPassword);
        var current = form.CurrentPassword;
        if (string.IsNullOrEmpty(current) || current.Length > 128)
            throw new ApiError(400, "Введите текущий пароль.");
        await using var db = await store.Open();
        await using var tx = await db.BeginTransactionAsync();
        await db.QuerySingleAsync<string>("SELECT id FROM users WHERE id=@id FOR UPDATE", new { id }, tx);
        var account = await Session(db, id, tx);
        if (account is null || account.Banned) throw Denied();
        if (hasher.VerifyHashedPassword(account.Username, account.PasswordHash, current)
            == PasswordVerificationResult.Failed)
            throw new ApiError(400, "Текущий пароль введён неверно.");
        var hash = hasher.HashPassword(account.Username, replacement);
        var result = await db.ExecuteAsync(
            "UPDATE users SET password_hash=@hash WHERE id=@id AND password_hash=@old",
            new { id, hash, old = account.PasswordHash }, tx);
        if (result == 0) throw new ApiError(409, "Пароль уже изменён. Войдите повторно.");
        await db.ExecuteAsync("DELETE FROM account_tokens WHERE user_id=@id AND kind='reset'", new { id }, tx);
        await tx.CommitAsync();
        await voice.RemoveUser(id);
        await SignIn(context, id, account.Username, hash, account.SessionRevision);
        return Results.NoContent();
    }

    private static async Task<IResult> CancelSubscription(ClaimsPrincipal user, Store store)
    {
        await using var db = await store.Open();
        await db.ExecuteAsync("""
            UPDATE subscriptions
            SET status='cancelled', auto_renew=0, cancelled_at=CURRENT_TIMESTAMP
            WHERE user_id=@id AND plan_type<>'FREE' AND status IN ('active','trial')
            """, new { id = user.Me() });
        return Results.NoContent();
    }

    private static async Task<IResult> UploadImage(HttpRequest request, Uploads uploads) =>
        Results.Ok(new { url = await uploads.SaveImage(await Uploads.ReadSingle(request)) });

    private static IResult GetImage(string id, Uploads uploads)
    {
        var image = uploads.Image(id);
        return Results.File(image.Path, image.Mime, enableRangeProcessing: true);
    }

    internal static string Password(string? password) => password is { Length: >= 10 and <= 128 } &&
        !string.IsNullOrWhiteSpace(password) ? password : throw new ApiError(400, "Пароль: от 10 до 128 символов.");

    private static Task SignIn(HttpContext context, string id, string username, string hash, ulong revision = 0) =>
        context.SignInAsync(new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim(ClaimTypes.NameIdentifier, id), new Claim(ClaimTypes.Name, username),
             new Claim(SessionStampClaim, SessionStamp(hash, revision))], CookieAuthenticationDefaults.AuthenticationScheme)),
            new AuthenticationProperties { IsPersistent = true });

    [GeneratedRegex("^[a-z0-9][a-z0-9_.-]{2,31}$", RegexOptions.CultureInvariant)]
    private static partial Regex Username();

    internal sealed class Account
    {
        public string Id { get; init; } = "";
        public string Username { get; init; } = "";
        public string DisplayName { get; init; } = "";
        public string PasswordHash { get; init; } = "";
        public ulong SessionRevision { get; init; }
        public bool Banned { get; init; }
        public bool PlatformAdmin { get; init; }
        public bool AllowsSession(string? stamp) =>
            !Banned && stamp == SessionStamp(PasswordHash, SessionRevision);
    }

    internal sealed record RegisterForm(string? Username, string? DisplayName, string? Email, string? Password);
    internal sealed record LoginForm(string? Login, string? Password);
    internal sealed record EditProfile(string? DisplayName, string? Bio, string? Status, string? AvatarUrl, string? BannerUrl);
    internal sealed record ChangePasswordForm(string? CurrentPassword, string? NewPassword);
}
