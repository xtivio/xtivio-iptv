using System.Diagnostics;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Xtivio.Windows;

/// <summary>
/// The Windows shell: one window with a WebView2 that shows the shared web code from the "web" folder next to the exe.
/// The page is served from http://127.0.0.1:47831/ by LocalServer (plain http on purpose: streams are http), so its storage
/// (playlists, settings) stays between runs in %LOCALAPPDATA%\Xtivio. Portal requests that need MAG headers go to PortalHttp.
/// </summary>
public sealed class MainForm : Form
{
    private const int PreferredPort = 47831;      // fixed so the page keeps the same origin (and its saved data) between runs
    private string Origin = "";
    private LocalServer? _server;

    private readonly WebView2 _web = new();
    private readonly PortalHttp _portal;
    private FormBorderStyle _savedBorder = FormBorderStyle.Sizable;
    private FormWindowState _savedState = FormWindowState.Normal;
    private bool _fullscreen;
    private bool _deleteDataOnExit;
    private MenuStrip? _menu;
    private static readonly string DataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Xtivio");

    public MainForm()
    {
        Text = "Xtivio IPTV";
        BackColor = Color.FromArgb(0x10, 0x14, 0x18);
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(1280, 720);
        MinimumSize = new Size(640, 360);
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { /* no icon is fine */ }

        _portal = new PortalHttp(PostToPage);

        _web.Dock = DockStyle.Fill;
        _web.DefaultBackgroundColor = BackColor;
        Controls.Add(_web);
        BuildMenu();

        Load += async (_, _) => await StartAsync();
        Resize += (_, _) => FitZoom();
        _web.SizeChanged += (_, _) => FitZoom();
        FormClosed += (_, _) => { if (_deleteDataOnExit) RemoveDataAfterExit(); };
        DpiChanged += (_, _) => FitZoom();
    }

    /// <summary>
    /// The page is laid out for a canvas of exactly 1280 or 1920 CSS pixels wide (16:9). The page is zoomed so the window
    /// shows one of those: 1920 for windows 1700 CSS pixels or wider, else 1280, and a window that is not 16:9 is
    /// zoomed out far enough that the canvas height fits as well.
    /// </summary>
    private void FitZoom()
    {
        if (_web.CoreWebView2 == null || WindowState == FormWindowState.Minimized) return;
        double scale = DeviceDpi / 96.0;
        double cssWidth = _web.ClientSize.Width / scale;
        double cssHeight = _web.ClientSize.Height / scale;
        if (cssWidth < 100 || cssHeight < 100) return;
        double target = cssWidth >= 1700 ? 1920 : 1280;
        double z = Math.Clamp(Math.Min(cssWidth / target, cssHeight / (target * 9 / 16)), 0.25, 2.0);
        if (Math.Abs(_web.ZoomFactor - z) > 0.005) _web.ZoomFactor = z;
    }

    private async Task StartAsync()
    {
        string webDir = Path.Combine(AppContext.BaseDirectory, "web");
        if (!File.Exists(Path.Combine(webDir, "index.html")))
        {
            MessageBox.Show(this, "The web folder is missing next to the program:\n" + webDir, "Xtivio IPTV", MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
            return;
        }

        try
        {
            string data = Path.Combine(DataDir, "WebView2");
            // The page only ever loads our own bundled code. These switches let it read playlists and guides from any
            // address (cross-origin and plain http), which is what every other Xtivio platform allows.
            var options = new CoreWebView2EnvironmentOptions
            {
                AdditionalBrowserArguments = "--autoplay-policy=no-user-gesture-required --disable-web-security --allow-running-insecure-content",
            };
            var env = await CoreWebView2Environment.CreateAsync(null, data, options);
            await _web.EnsureCoreWebView2Async(env);
        }
        catch (WebView2RuntimeNotFoundException)
        {
            MessageBox.Show(this,
                "Xtivio needs the Microsoft Edge WebView2 Runtime, which this PC does not have.\n\nThe download page opens next.",
                "Xtivio IPTV", MessageBoxButtons.OK, MessageBoxIcon.Information);
            OpenExternal("https://developer.microsoft.com/microsoft-edge/webview2/");
            Close();
            return;
        }

        var core = _web.CoreWebView2;
        _server = new LocalServer(webDir, PreferredPort);
        Origin = _server.Origin;
        core.Settings.IsZoomControlEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.IsPasswordAutosaveEnabled = false;
        core.Settings.IsGeneralAutofillEnabled = false;

        // Tells the page it runs inside this shell (portal-net.js then uses the native transport), and turns F11 into a message.
        await core.AddScriptToExecuteOnDocumentCreatedAsync(
            "window.XtivioWindows=true;window.XtivioWindowsProxy='/_p/" + _server!.Token + "';" +
            "document.addEventListener('DOMContentLoaded',function(){document.documentElement.setAttribute('data-win','1');});" +
            "document.addEventListener('keydown',function(e){if(e.key==='F11'){e.preventDefault();" +
            "window.chrome.webview.postMessage({t:'fullscreen'});}},true);");

        core.WebMessageReceived += OnWebMessage;
        core.WindowCloseRequested += (_, _) => Close();                       // window.close() is how the page exits
        core.ContainsFullScreenElementChanged += (_, _) => SetFullscreen(core.ContainsFullScreenElement);
        core.NewWindowRequested += (_, e) => { e.Handled = true; OpenExternal(e.Uri); };
        core.NavigationStarting += (_, e) =>
        {
            if (!e.Uri.StartsWith(Origin, StringComparison.OrdinalIgnoreCase) && !e.Uri.StartsWith("about:", StringComparison.OrdinalIgnoreCase))
            {
                e.Cancel = true;
                OpenExternal(e.Uri);
            }
        };

        FitZoom();
        core.Navigate(Origin + "index.html");
    }

    private void OnWebMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        // Only our own page may talk to the shell.
        if (!e.Source.StartsWith(Origin, StringComparison.OrdinalIgnoreCase)) return;
        try
        {
            using var doc = JsonDocument.Parse(e.WebMessageAsJson);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("t", out var tp)) return;
            switch (tp.GetString())
            {
                case "portalFetch":
                    _portal.Fetch(
                        Str(root, "id"), Str(root, "url"), Str(root, "headers"),
                        root.TryGetProperty("idleMs", out var im) && im.TryGetInt32(out var idle) ? idle : 12000,
                        root.TryGetProperty("maxBytes", out var mb) && mb.TryGetInt64(out var max) ? max : 0);
                    break;
                case "portalCancel":
                    _portal.Cancel(Str(root, "id"));
                    break;
                case "fullscreen":
                    SetFullscreen(!_fullscreen);
                    break;
            }
        }
        catch (JsonException) { /* a message we do not understand is ignored */ }
    }

    private static string Str(JsonElement o, string name) =>
        o.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() ?? "" : "";

    /// <summary>Posts one object to the page. Safe from any thread.</summary>
    private void PostToPage(object message)
    {
        string json = JsonSerializer.Serialize(message);
        try
        {
            if (IsDisposed || !IsHandleCreated) return;
            BeginInvoke(() =>
            {
                var core = _web.CoreWebView2;
                if (core != null) core.PostWebMessageAsJson(json);
            });
        }
        catch (InvalidOperationException) { /* the window is closing (this also covers ObjectDisposedException) */ }
    }

    /// <summary>A small menu for the things a person needs that the page does not offer. Hidden in full screen.</summary>
    private void BuildMenu()
    {
        var menu = new MenuStrip { BackColor = Color.FromArgb(0x16, 0x1b, 0x20), ForeColor = Color.Gainsboro };
        var m = new ToolStripMenuItem("Xtivio");
        m.DropDownItems.Add("Full screen\tF11", null, (_, _) => SetFullscreen(!_fullscreen));
        m.DropDownItems.Add(new ToolStripSeparator());
        m.DropDownItems.Add("Open the folder where Xtivio keeps my data", null, (_, _) => OpenDataFolder());
        m.DropDownItems.Add("Delete my data and close Xtivio...", null, (_, _) => DeleteDataAndClose());
        m.DropDownItems.Add(new ToolStripSeparator());
        m.DropDownItems.Add("Exit", null, (_, _) => Close());
        menu.Items.Add(m);
        MainMenuStrip = menu;
        _menu = menu;
        Controls.Add(menu);
    }

    private void OpenDataFolder()
    {
        try
        {
            Directory.CreateDirectory(DataDir);
            Process.Start(new ProcessStartInfo("explorer.exe", "\"" + DataDir + "\"") { UseShellExecute = true });
        }
        catch { /* no explorer */ }
    }

    private void DeleteDataAndClose()
    {
        var r = MessageBox.Show(this,
            "This removes everything Xtivio saved on this computer: your playlists, settings, favorites and watch history.\n\n" +
            "Xtivio will close. To use it again you add your sources again.\n\nDelete the data and close Xtivio?",
            "Xtivio IPTV", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
        if (r != DialogResult.Yes) return;
        _deleteDataOnExit = true;
        Close();
    }

    /// <summary>The web view still holds its files while the window closes, so a small helper waits a few seconds and then deletes the folder.</summary>
    private static void RemoveDataAfterExit()
    {
        try
        {
            var psi = new ProcessStartInfo("cmd.exe", "/c ping -n 4 127.0.0.1 >nul & rmdir /s /q \"" + DataDir + "\"")
            {
                CreateNoWindow = true,
                UseShellExecute = false,
                WindowStyle = ProcessWindowStyle.Hidden,
            };
            Process.Start(psi);
        }
        catch { /* the folder can be deleted by hand */ }
    }

    private void SetFullscreen(bool on)
    {
        if (on == _fullscreen) return;
        _fullscreen = on;
        if (_menu != null) _menu.Visible = !on;
        if (on)
        {
            _savedBorder = FormBorderStyle;
            _savedState = WindowState;
            WindowState = FormWindowState.Normal;      // a maximized window will not go fullscreen otherwise
            FormBorderStyle = FormBorderStyle.None;
            WindowState = FormWindowState.Maximized;
        }
        else
        {
            FormBorderStyle = _savedBorder;
            WindowState = _savedState;
        }
    }

    private static void OpenExternal(string uri)
    {
        if (!(uri.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || uri.StartsWith("https://", StringComparison.OrdinalIgnoreCase))) return;
        try { Process.Start(new ProcessStartInfo(uri) { UseShellExecute = true }); } catch { /* no browser */ }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) { _web.Dispose(); _server?.Dispose(); }
        base.Dispose(disposing);
    }
}
