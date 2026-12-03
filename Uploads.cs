using static Discort.Web;

namespace Discort;

internal sealed class Uploads
{
    public const int MaxBytes = 20 * 1024 * 1024;
    public const int MaxImageBytes = 5 * 1024 * 1024;
    private const string ImagePrefix = "/api/images/";
    private readonly string _images;
    private readonly string _files;

    public Uploads(string root)
    {
        _images = Directory.CreateDirectory(Path.Combine(root, "images")).FullName;
        _files = Directory.CreateDirectory(Path.Combine(root, "files")).FullName;
    }

    public static async Task<IFormFile> ReadSingle(HttpRequest request)
    {
        if (!request.HasFormContentType) throw new ApiError(400, "Ожидается файл.");
        var form = await request.ReadFormAsync(request.HttpContext.RequestAborted);
        return form.Files.Count == 1 ? form.Files[0] : throw new ApiError(400, "Выберите один файл.");
    }

    public async Task<string> SaveImage(IFormFile file)
    {
        CheckSize(file, MaxImageBytes);
        var (extension, _) = await ImageType(file)
            ?? throw new ApiError(400, "Поддерживаются изображения PNG, JPEG, GIF и WebP.");
        var name = $"{Id()}.{extension}";
        await Write(file, Path.Combine(_images, name));
        return ImagePrefix + name;
    }

    public (string Path, string Mime) Image(string name)
    {
        var url = ImageUrl(ImagePrefix + name);
        var path = Path.Combine(_images, url![ImagePrefix.Length..]);
        return File.Exists(path) ? (path, MimeFor(Path.GetExtension(path))) : throw Missing("Изображение");
    }

    public static string? ImageUrl(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        if (!value.StartsWith(ImagePrefix, StringComparison.Ordinal))
            throw new ApiError(400, "Загрузите изображение через Discort.");
        var name = value[ImagePrefix.Length..];
        var extension = Path.GetExtension(name);
        var id = Path.GetFileNameWithoutExtension(name);
        if (!Guid.TryParseExact(id, "D", out _) || name != id + extension ||
            extension is not (".png" or ".jpg" or ".gif" or ".webp"))
            throw new ApiError(400, "Неверная ссылка на изображение.");
        return value;
    }

    public async Task<(string Name, string Mime, long Length)> SaveAttachment(IFormFile file, string id)
    {
        CheckSize(file, MaxBytes);
        var image = await ImageType(file);
        var original = Path.GetFileName(file.FileName.Replace('\\', '/'));
        var filename = new string(original.Where(c => !char.IsControl(c)).Take(255).ToArray());
        var path = AttachmentPath(id);
        await Write(file, path);
        return (filename.Length == 0 ? "файл" : filename, image?.Mime ?? "application/octet-stream", file.Length);
    }

    public string AttachmentPath(string id) => Path.Combine(_files, Id(id));
    public void RemoveAttachment(string id) => File.Delete(AttachmentPath(id));

    private static async Task Write(IFormFile file, string path)
    {
        try
        {
            await using var target = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, true);
            await file.CopyToAsync(target);
        }
        catch
        {
            File.Delete(path);
            throw;
        }
    }

    private static void CheckSize(IFormFile file, int max)
    {
        if (file.Length <= 0 || file.Length > max)
            throw new ApiError(400, $"Размер файла должен быть от 1 байта до {max / (1024 * 1024)} МБ.");
    }

    private static async Task<(string Extension, string Mime)?> ImageType(IFormFile file)
    {
        var header = new byte[12];
        await using var stream = file.OpenReadStream();
        if (await stream.ReadAtLeastAsync(header, header.Length, throwOnEndOfStream: false) < header.Length)
            return null;
        if (header.AsSpan(0, 8).SequenceEqual(new byte[] { 137, 80, 78, 71, 13, 10, 26, 10 })) return ("png", "image/png");
        if (header.AsSpan(0, 3).SequenceEqual(new byte[] { 255, 216, 255 })) return ("jpg", "image/jpeg");
        if (header.AsSpan(0, 6).SequenceEqual("GIF87a"u8) || header.AsSpan(0, 6).SequenceEqual("GIF89a"u8)) return ("gif", "image/gif");
        if (header.AsSpan(0, 4).SequenceEqual("RIFF"u8) && header.AsSpan(8, 4).SequenceEqual("WEBP"u8)) return ("webp", "image/webp");
        return null;
    }

    private static string MimeFor(string ext) => ext switch
    {
        ".png" => "image/png", ".jpg" => "image/jpeg", ".gif" => "image/gif", _ => "image/webp"
    };
}
