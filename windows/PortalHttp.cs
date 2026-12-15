using System.Collections.Concurrent;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Xtivio.Windows;

/// <summary>
/// Plain HTTP GET for the web layer's direct Stalker client (assets/js/stalker-direct.js), the Windows twin of
/// PortalHttp.kt. A web view cannot send the headers a MAG box sends (Cookie, Referer and User-Agent are fixed by
/// the browser), so the page hands the whole request here. This class only moves bytes: it sets the headers the
/// page gives, reads the answer as UTF-8 text and passes it back in chunks. All portal logic stays in the page.
///
/// Answers go to the page as { t: "portal", id, type, data }:
///   chunk  data = a piece of the body (string)
///   done   data = { status } on success, { status: 0, err } on failure; err is "network", "timeout" or "too-large"
/// "done" is sent exactly once per request, except after Cancel (nothing more is sent then).
/// </summary>
internal sealed partial class PortalHttp
{
    private const int ChunkChars = 65536;

    private readonly Action<object> _post;
    private readonly HttpClient _http;
    private readonly ConcurrentDictionary<string, Req> _live = new();

    private sealed class Req
    {
        public readonly CancellationTokenSource Cts = new();
        public volatile bool Stopped;
    }

    [GeneratedRegex("^[A-Za-z0-9_-]{1,40}$")]
    private static partial Regex IdOk();

    public PortalHttp(Action<object> post)
    {
        _post = post;
        var handler = new SocketsHttpHandler
        {
            AutomaticDecompression = DecompressionMethods.All,
            UseCookies = false,                 // the page sends its own Cookie header as it is
            AllowAutoRedirect = true,
            MaxAutomaticRedirections = 10,
            ConnectTimeout = TimeSpan.FromSeconds(15),
            PooledConnectionLifetime = TimeSpan.FromMinutes(2),
        };
        _http = new HttpClient(handler) { Timeout = Timeout.InfiniteTimeSpan };   // idle time is handled per request
    }

    public void Fetch(string id, string url, string headersJson, int idleMs, long maxBytes)
    {
        if (!IdOk().IsMatch(id)) return;
        if (!(url.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || url.StartsWith("https://", StringComparison.OrdinalIgnoreCase)))
        {
            Emit(id, "done", new { status = 0, err = "network" });
            return;
        }
        var req = new Req();
        _live[id] = req;
        int idle = Math.Clamp(idleMs, 2000, 120000);
        _ = Task.Run(() => RunAsync(id, req, url, headersJson, idle, maxBytes));
    }

    public void Cancel(string id)
    {
        if (_live.TryRemove(id, out var req))
        {
            req.Stopped = true;
            try { req.Cts.Cancel(); } catch (ObjectDisposedException) { }
        }
    }

    private async Task RunAsync(string id, Req req, string url, string headersJson, int idleMs, long maxBytes)
    {
        try
        {
            using var message = new HttpRequestMessage(HttpMethod.Get, url);
            if (!string.IsNullOrWhiteSpace(headersJson))
            {
                using var doc = JsonDocument.Parse(headersJson);
                if (doc.RootElement.ValueKind == JsonValueKind.Object)
                {
                    foreach (var p in doc.RootElement.EnumerateObject())
                    {
                        string v = p.Value.ValueKind == JsonValueKind.String ? p.Value.GetString() ?? "" : p.Value.ToString();
                        message.Headers.TryAddWithoutValidation(p.Name, v);   // no validation: a MAG User-Agent is not a valid product token
                    }
                }
            }

            req.Cts.CancelAfter(idleMs);                                       // connect and headers
            using var resp = await _http.SendAsync(message, HttpCompletionOption.ResponseHeadersRead, req.Cts.Token).ConfigureAwait(false);
            int status = (int)resp.StatusCode;

            await using var stream = await resp.Content.ReadAsStreamAsync(req.Cts.Token).ConfigureAwait(false);
            var bytes = new byte[ChunkChars];
            var chars = new char[Encoding.UTF8.GetMaxCharCount(ChunkChars)];
            var decoder = Encoding.UTF8.GetDecoder();                          // keeps a character that is split between two reads
            long total = 0;
            while (true)
            {
                req.Cts.CancelAfter(idleMs);                                   // idle time allowed between pieces
                int n = await stream.ReadAsync(bytes.AsMemory(0, bytes.Length), req.Cts.Token).ConfigureAwait(false);
                if (n <= 0) break;
                int cn = decoder.GetChars(bytes, 0, n, chars, 0, false);
                total += cn;
                if (maxBytes > 0 && total > maxBytes)
                {
                    if (_live.TryRemove(id, out _)) Emit(id, "done", new { status = 0, err = "too-large" });
                    return;
                }
                if (cn > 0) Emit(id, "chunk", new string(chars, 0, cn));
            }
            if (_live.TryRemove(id, out _)) Emit(id, "done", new { status });
        }
        catch (OperationCanceledException)
        {
            if (!req.Stopped && _live.TryRemove(id, out _)) Emit(id, "done", new { status = 0, err = "timeout" });
        }
        catch (Exception)
        {
            if (!req.Stopped && _live.TryRemove(id, out _)) Emit(id, "done", new { status = 0, err = "network" });
        }
        finally
        {
            _live.TryRemove(id, out _);
            req.Cts.Dispose();
        }
    }

    private void Emit(string id, string type, object data) => _post(new { t = "portal", id, type, data });
}
