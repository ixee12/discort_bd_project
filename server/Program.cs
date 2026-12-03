using System.Security.Claims;
using System.Text;
using System.Text.Json;
using System.Threading.RateLimiting;
using Dapper;
using Discort;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.RateLimiting;
using MySqlConnector;

Console.OutputEncoding = Encoding.UTF8;
var roleCommand = args.Length > 0 && args[0] is "--grant-admin" or "--revoke-admin";
if (roleCommand && args.Length != 2)
{
    Console.Error.WriteLine("Usage: dotnet Discort.dll --grant-admin USERNAME | --revoke-admin USERNAME");
    Environment.ExitCode = 2;
    return;
}
var builder = WebApplication.CreateBuilder(roleCommand ? [] : args);
var config = builder.Configuration;
var dataPath = Path.GetFullPath(config["Discort:DataPath"] ?? "data", builder.Environment.ContentRootPath);
var store = new Store(config.GetConnectionString("Discort")
    ?? throw new InvalidOperationException("ConnectionStrings:Discort is required."));

DefaultTypeMap.MatchNamesWithUnderscores = true;
if (roleCommand)
{
    try { await PlatformAdmin.SetRole(store, args[1], args[0] == "--grant-admin"); }
    catch (ApiError error) { Console.Error.WriteLine(error.Message); Environment.ExitCode = 1; }
    return;
}
Directory.CreateDirectory(dataPath);
builder.Services.AddSingleton(store);
builder.Services.AddSingleton(new Uploads(dataPath));
builder.Services.AddSingleton(new AccountMail(config, dataPath));
builder.Services.AddSingleton<Presence>();
builder.Services.AddSingleton<Voice>();
builder.Services.AddSingleton<Events>();
builder.Services.AddHostedService<MessageRetention>();
builder.Services.AddSingleton<IPasswordHasher<string>, PasswordHasher<string>>();
builder.Services.AddDataProtection().SetApplicationName("Discort")
    .PersistKeysToFileSystem(Directory.CreateDirectory(Path.Combine(dataPath, "keys")));
builder.Services.AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme).AddCookie(options =>
{
    options.Cookie.Name = "Discort.Session";
    options.Cookie.HttpOnly = true;
    options.Cookie.SameSite = SameSiteMode.Lax;
    options.Cookie.SecurePolicy = config.GetValue<bool>("Discort:SecureCookies")
        ? CookieSecurePolicy.Always : CookieSecurePolicy.SameAsRequest;
    options.ExpireTimeSpan = TimeSpan.FromDays(14);
    options.SlidingExpiration = true;
    options.Events.OnRedirectToLogin = context =>
    {
        context.Response.StatusCode = StatusCodes.Status401Unauthorized;
        return Task.CompletedTask;
    };
    options.Events.OnRedirectToAccessDenied = context =>
    {
        context.Response.StatusCode = StatusCodes.Status403Forbidden;
        return Task.CompletedTask;
    };
    options.Events.OnValidatePrincipal = async context =>
    {
        await using var db = await store.Open();
        var account = await Accounts.Session(db, context.Principal?.FindFirstValue(ClaimTypes.NameIdentifier));
        if (account is null || !account.AllowsSession(context.Principal?.FindFirstValue(Web.SessionStampClaim)))
        {
            context.RejectPrincipal();
            return;
        }
        if (context.Principal?.Identity is ClaimsIdentity identity)
        {
            foreach (var claim in identity.FindAll(Web.PlatformAdminClaim).ToArray()) identity.RemoveClaim(claim);
            if (account.PlatformAdmin) identity.AddClaim(new Claim(Web.PlatformAdminClaim, "1"));
        }
    };
});
builder.Services.AddAuthorization(options => options.AddPolicy("platform-admin", policy =>
    policy.RequireAuthenticatedUser().RequireClaim(Web.PlatformAdminClaim, "1")));
builder.Services.AddSignalR(options => options.MaximumReceiveMessageSize = 24 * 1024);
builder.Services.ConfigureHttpJsonOptions(options =>
    options.SerializerOptions.PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower);
builder.Services.Configure<FormOptions>(options =>
    options.MultipartBodyLengthLimit = Uploads.MaxBytes + 64 * 1024);
builder.Services.AddRateLimiter(options =>
{
    options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    options.AddPolicy("auth", context => RateLimitPartition.GetFixedWindowLimiter(
        context.Connection.RemoteIpAddress?.ToString() ?? "local",
        _ => new FixedWindowRateLimiterOptions { PermitLimit = 25, Window = TimeSpan.FromMinutes(1) }));
});

var app = builder.Build();
app.Use(async (context, next) =>
{
    context.Response.Headers.XContentTypeOptions = "nosniff";
    context.Response.Headers["Referrer-Policy"] = "same-origin";
    context.Response.Headers["X-Frame-Options"] = "DENY";
    if (context.Request.Path.StartsWithSegments("/api"))
        context.Response.Headers.CacheControl = "no-store";

    try
    {
        var request = context.Request;
        if (request.Path.StartsWithSegments("/api") &&
            !HttpMethods.IsGet(request.Method) && !HttpMethods.IsHead(request.Method) &&
            request.Headers["X-Discort-Request"] != "1")
            throw new ApiError(403, "Запрос отклонён. Обновите страницу.");

        if (request.Path.StartsWithSegments("/hubs") && request.Headers.TryGetValue("Origin", out var origin))
        {
            var configuredOrigin = config["Discort:PublicOrigin"];
            var expectedOrigin = string.IsNullOrWhiteSpace(configuredOrigin)
                ? $"{request.Scheme}://{request.Host}" : configuredOrigin.TrimEnd('/');
            if (!string.Equals(origin.ToString(), expectedOrigin, StringComparison.OrdinalIgnoreCase))
                throw new ApiError(403, "Недопустимый источник подключения.");
        }

        await next();
    }
    catch (ApiError error) when (!context.Response.HasStarted)
    {
        await Web.WriteError(context, error.Status, error.Message);
    }
    catch (MySqlException error) when (!context.Response.HasStarted && error.Number == 1062)
    {
        await Web.WriteError(context, 409, "Такая запись уже существует.");
    }
    catch (MySqlException error) when (!context.Response.HasStarted && error.Number is 1205 or 1213)
    {
        await Web.WriteError(context, 409, "Данные изменяются другим запросом. Повторите действие.");
    }
    catch (Exception error) when (!context.Response.HasStarted && !context.RequestAborted.IsCancellationRequested)
    {
        app.Logger.LogError(error, "Request failed: {Method} {Path}", context.Request.Method, context.Request.Path);
        await Web.WriteError(context, 500, "Ошибка сервера. Попробуйте ещё раз.");
    }
});
app.UseDefaultFiles();
app.UseStaticFiles();
app.UseAuthentication();
app.UseAuthorization();
app.UseRateLimiter();

app.MapGet("/api/health", async (Store database) =>
{
    await using var db = await database.Open();
    await db.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM notifications WHERE 1=0");
    await db.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM account_tokens WHERE 1=0");
    await db.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM platform_admins WHERE 1=0");
    await db.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM platform_bans WHERE 1=0");
    await db.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM platform_audit WHERE 1=0");
    return Results.Ok(new { status = "ok" });
});
Accounts.Map(app);
var api = app.MapGroup("/api").RequireAuthorization();
Communities.Map(api);
Messages.Map(api);
Social.Map(api);
PlatformAdmin.Map(api);
api.MapGet("/voice/config", (IConfiguration configuration) =>
    Results.Ok(configuration.GetSection("Discort:IceServers").Get<IceServer[]>() ?? []));
app.MapHub<ChatHub>("/hubs/chat", options => options.CloseOnAuthenticationExpiration = true)
    .RequireAuthorization();
app.Map("/api/{**path}", () => Results.NotFound());
app.MapFallbackToFile("index.html");
app.Run();

internal sealed record IceServer(string[] Urls, string? Username, string? Credential);
