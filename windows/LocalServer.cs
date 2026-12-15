using System.Net;
using System.Net.Sockets;
using System.Text;

namespace Xtivio.Windows;

/// <summary>
/// Serves the bundled web folder on http://127.0.0.1:PORT/ for this machine only. The page has to be plain http:
/// a page on https makes Chromium upgrade every http stream it plays to https, and nearly all IPTV servers
/// have no TLS, which ended in net::ERR_SSL_VERSION_OR_CIPHER_MISMATCH. 127.0.0.1 still counts as a secure context.
/// Read-only, GET and HEAD only, files under the web folder only, never reachable from another computer.
/// </summary>
internal sealed class LocalServer : IDisposable
{
    private readonly string _root;
    private readonly TcpListener _listener;
    private readonly CancellationTokenSource _cts = new();
    private static readonly HttpClient Upstream = MakeUpstream();

    public int Port { get; }

    /// <summary>Random per run. The page gets it from the shell, so no other web page or program can use the stream fetch.</summary>
    public string Token { get; } = Convert.ToHexString(System.Security.Cryptography.RandomNumberGenerator.GetBytes(16)).ToLowerInvariant();

    private static HttpClient MakeUpstream() => new(new SocketsHttpHandler
    {
        AllowAutoRedirect = true,
        MaxAutomaticRedirections = 10,
        AutomaticDecompression = DecompressionMethods.None,   // the body is handed on untouched
        UseCookies = false,
        ConnectTimeout = TimeSpan.FromSeconds(15),
        PooledConnectionLifetime = TimeSpan.FromMinutes(2),
    }) { Timeout = Timeout.InfiniteTimeSpan };

    private static readonly Dictionary<string, string> Types = new(StringComparer.OrdinalIgnoreCase)
    {
        [".html"] = "text/html; charset=utf-8", [".js"] = "text/javascript; charset=utf-8", [".css"] = "text/css; charset=utf-8",
        [".json"] = "application/json; charset=utf-8", [".png"] = "image/png", [".jpg"] = "image/jpeg", [".jpeg"] = "image/jpeg",
        [".gif"] = "image/gif", [".svg"] = "image/svg+xml", [".ico"] = "image/x-icon", [".webp"] = "image/webp",
        [".woff"] = "font/woff", [".woff2"] = "font/woff2", [".ttf"] = "font/ttf", [".otf"] = "font/otf",
        [".txt"] = "text/plain; charset=utf-8", [".wasm"] = "application/wasm", [".map"] = "application/json",
    };

    /// <summary>Takes the preferred port so the page keeps the same origin (and so its saved data) between runs; any free port if that one is taken.</summary>
    public LocalServer(string root, int preferredPort)
    {
        _root = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        TcpListener? l = null;
        foreach (int p in new[] { preferredPort, 0 })
        {
            try { l = new TcpListener(IPAddress.Loopback, p); l.Start(); break; }
            catch (SocketException) { l = null; }
        }
        _listener = l ?? throw new InvalidOperationException("No local port is free.");
        Port = ((IPEndPoint)_listener.LocalEndpoint).Port;
        _ = Task.Run(AcceptLoop);
    }

    public string Origin => "http://127.0.0.1:" + Port + "/";

    private async Task AcceptLoop()
    {
        while (!_cts.IsCancellationRequested)
        {
            TcpClient c;
            try { c = await _listener.AcceptTcpClientAsync(_cts.Token).ConfigureAwait(false); }
            catch { return; }
            _ = Task.Run(() => Handle(c));
        }
    }

    private async Task Handle(TcpClient c)
    {
        using (c)
        {
            try
            {
                c.NoDelay = true;
                using var s = c.GetStream();
                s.ReadTimeout = 10000;
                var head = new StringBuilder();
                var one = new byte[1];
                while (head.Length < 16384)
                {
                    int n = await s.ReadAsync(one.AsMemory(0, 1), _cts.Token).ConfigureAwait(false);
                    if (n <= 0) return;
                    head.Append((char)one[0]);
                    if (head.Length >= 4 && head[^4] == '\r' && head[^3] == '\n' && head[^2] == '\r' && head[^1] == '\n') break;
                }
                string[] lines = head.ToString().Split('\n');
                string line = lines[0].Trim();
                string[] parts = line.Split(' ');
                var hdr = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                for (int i = 1; i < lines.Length; i++)
                {
                    int c0 = lines[i].IndexOf(':');
                    if (c0 > 0) hdr[lines[i][..c0].Trim()] = lines[i][(c0 + 1)..].Trim();
                }
                if (parts.Length < 2 || (parts[0] != "GET" && parts[0] != "HEAD")) { await Send(s, 405, "text/plain", Array.Empty<byte>(), false); return; }

                if (parts[1].StartsWith("/_p/", StringComparison.Ordinal))
                {
                    await Proxy(s, parts[0], parts[1], hdr);
                    return;
                }
                string path = parts[1];
                int q = path.IndexOfAny(new[] { '?', '#' });
                if (q >= 0) path = path[..q];
                path = Uri.UnescapeDataString(path).Replace('/', Path.DirectorySeparatorChar).TrimStart(Path.DirectorySeparatorChar);
                if (path.Length == 0) path = "index.html";
                string full = Path.GetFullPath(Path.Combine(_root, path));
                if (!full.StartsWith(_root, StringComparison.OrdinalIgnoreCase) || !File.Exists(full))
                {
                    await Send(s, 404, "text/plain", Encoding.UTF8.GetBytes("Not found"), parts[0] == "HEAD");
                    return;
                }
                string ext = Path.GetExtension(full);
                byte[] body = await File.ReadAllBytesAsync(full, _cts.Token).ConfigureAwait(false);
                await Send(s, 200, Types.TryGetValue(ext, out var t) ? t : "application/octet-stream", body, parts[0] == "HEAD");
            }
            catch { /* a dropped connection is not an error */ }
        }
    }

    /// <summary>GET /_p/TOKEN?u=ENCODED_ADDRESS : fetches the address (following redirects) and streams the body back.</summary>
    private async Task Proxy(Stream s, string method, string target, Dictionary<string, string> hdr)
    {
        int q = target.IndexOf('?');
        string tokenPart = q < 0 ? target[4..] : target[4..q];
        string? addr = null;
        if (q >= 0)
        {
            foreach (string kv in target[(q + 1)..].Split('&'))
                if (kv.StartsWith("u=", StringComparison.Ordinal)) addr = Uri.UnescapeDataString(kv[2..]);
        }
        // Only our own page (right token, our own host name) may use this; no other site or program can reach other computers through it.
        bool hostOk = hdr.TryGetValue("Host", out var host) && (host == "127.0.0.1:" + Port);
        if (!hostOk || tokenPart != Token || addr == null || !(addr.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || addr.StartsWith("https://", StringComparison.OrdinalIgnoreCase)))
        {
            await Send(s, 403, "text/plain", Encoding.UTF8.GetBytes("Forbidden"), false);
            return;
        }
        try
        {
            using var req = new HttpRequestMessage(method == "HEAD" ? HttpMethod.Head : HttpMethod.Get, addr);
            if (hdr.TryGetValue("Range", out var range)) req.Headers.TryAddWithoutValidation("Range", range);
            if (hdr.TryGetValue("User-Agent", out var ua)) req.Headers.TryAddWithoutValidation("User-Agent", ua);
            using var headerWait = CancellationTokenSource.CreateLinkedTokenSource(_cts.Token);
            headerWait.CancelAfter(TimeSpan.FromSeconds(25));
            using var resp = await Upstream.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, headerWait.Token).ConfigureAwait(false);

            var sb = new StringBuilder();
            sb.Append("HTTP/1.1 ").Append((int)resp.StatusCode).Append(' ').Append(resp.ReasonPhrase ?? "OK").Append("\r\n");
            sb.Append("Content-Type: ").Append(resp.Content.Headers.ContentType?.ToString() ?? "application/octet-stream").Append("\r\n");
            if (resp.Content.Headers.ContentLength is long len) sb.Append("Content-Length: ").Append(len).Append("\r\n");
            if (resp.Content.Headers.ContentRange != null) sb.Append("Content-Range: ").Append(resp.Content.Headers.ContentRange).Append("\r\n");
            if (resp.Headers.AcceptRanges.Count > 0) sb.Append("Accept-Ranges: ").Append(string.Join(", ", resp.Headers.AcceptRanges)).Append("\r\n");
            sb.Append("Cache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n");
            await s.WriteAsync(Encoding.ASCII.GetBytes(sb.ToString()), _cts.Token).ConfigureAwait(false);
            await s.FlushAsync().ConfigureAwait(false);
            if (method == "HEAD") return;

            await using var body = await resp.Content.ReadAsStreamAsync(_cts.Token).ConfigureAwait(false);
            var buf = new byte[32768];
            while (true)
            {
                int n = await body.ReadAsync(buf.AsMemory(0, buf.Length), _cts.Token).ConfigureAwait(false);
                if (n <= 0) break;
                await s.WriteAsync(buf.AsMemory(0, n), _cts.Token).ConfigureAwait(false);   // fails when the player has closed: ends the loop and the upstream request
            }
        }
        catch
        {
            try { await Send(s, 502, "text/plain", Encoding.UTF8.GetBytes("Bad gateway"), false); } catch { }
        }
    }

    private static async Task Send(Stream s, int code, string type, byte[] body, bool headOnly)
    {
        string reason = code switch { 200 => "OK", 404 => "Not Found", 403 => "Forbidden", 405 => "Method Not Allowed", 502 => "Bad Gateway", _ => "Error" };
        string h = $"HTTP/1.1 {code} {reason}\r\nContent-Type: {type}\r\nContent-Length: {body.Length}\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n";
        await s.WriteAsync(Encoding.ASCII.GetBytes(h)).ConfigureAwait(false);
        if (!headOnly && body.Length > 0) await s.WriteAsync(body).ConfigureAwait(false);
        await s.FlushAsync().ConfigureAwait(false);
    }

    public void Dispose()
    {
        _cts.Cancel();
        try { _listener.Stop(); } catch { }
        _cts.Dispose();
    }
}
