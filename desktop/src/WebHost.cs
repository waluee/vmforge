using System.Diagnostics;
using System.Reflection;
using Microsoft.Web.WebView2.Core;

namespace VMForge.Desktop;

/// <summary>Встроенные в exe страницы и общая настройка WebView2.</summary>
static class WebHost
{
    public const string AppHost = "app.vmforge";
    public const string AppOrigin = "https://" + AppHost;

    static readonly Dictionary<string, string> Names = Assembly.GetExecutingAssembly().GetManifestResourceNames()
        .ToDictionary(n => n.Replace('\\', '/').ToLowerInvariant(), n => n);

    public static byte[] Get(string path)
    {
        if (!Names.TryGetValue(path.ToLowerInvariant(), out var real)) return null;
        using var s = Assembly.GetExecutingAssembly().GetManifestResourceStream(real);
        using var ms = new MemoryStream();
        s.CopyTo(ms);
        return ms.ToArray();
    }

    static string Mime(string path) => Path.GetExtension(path).ToLowerInvariant() switch
    {
        ".html" => "text/html; charset=utf-8",
        ".js" => "text/javascript; charset=utf-8",
        ".css" => "text/css; charset=utf-8",
        ".json" => "application/json",
        ".svg" => "image/svg+xml",
        ".png" => "image/png",
        ".ico" => "image/x-icon",
        _ => "application/octet-stream",
    };

    /// <summary>Отдаёт ресурс "web/..." как ответ на перехваченный запрос.</summary>
    public static void Serve(CoreWebView2Environment env, CoreWebView2WebResourceRequestedEventArgs e, string resource)
    {
        var data = Get(resource);
        e.Response = data == null
            ? env.CreateWebResourceResponse(null, 404, "Not Found", "Content-Type: text/plain")
            : env.CreateWebResourceResponse(new MemoryStream(data), 200, "OK", $"Content-Type: {Mime(resource)}\r\nCache-Control: no-cache");
    }

    /// <summary>Путь страницы приложения: https://app.vmforge/x → web/x.</summary>
    public static string MapApp(Uri u)
    {
        var p = Uri.UnescapeDataString(u.AbsolutePath);
        if (p == "/" || p == "") p = "/home.html";
        if (p.EndsWith('/')) p += "index.html";
        if (p.Contains("..")) return null;
        return "web" + p;
    }

    public static void Setup(CoreWebView2 core, CoreWebView2Environment env, Form owner)
    {
        var st = core.Settings;
        st.IsStatusBarEnabled = false;
        st.AreBrowserAcceleratorKeysEnabled = false;   // F5, Ctrl+P, Ctrl+F и т.п. уходят в ВМ, а не в браузер
        st.IsZoomControlEnabled = false;
        st.IsGeneralAutofillEnabled = false;
        st.IsPasswordAutosaveEnabled = false;
        st.AreDevToolsEnabled = Debugger.IsAttached || Environment.GetEnvironmentVariable("VMFORGE_DEVTOOLS") == "1";

        core.AddWebResourceRequestedFilter(AppOrigin + "/*", CoreWebView2WebResourceContext.All);
        core.WebResourceRequested += (s, e) =>
        {
            var u = new Uri(e.Request.Uri);
            if (u.Host == AppHost)
            {
                var res = MapApp(u);
                if (res != null) Serve(env, e, res);
            }
        };

        core.NewWindowRequested += (s, e) =>
        {
            e.Handled = true;
            OpenExternal(e.Uri);
        };

        // Скачивания (экспорт профилей, установщик) — через обычный диалог «Сохранить как».
        core.DownloadStarting += (s, e) =>
        {
            var deferral = e.GetDeferral();
            owner.BeginInvoke(() =>
            {
                try
                {
                    using var dlg = new SaveFileDialog
                    {
                        FileName = Path.GetFileName(e.ResultFilePath),
                        Filter = Path.GetExtension(e.ResultFilePath).ToLowerInvariant() switch
                        {
                            ".json" => "JSON|*.json|Все файлы|*.*",
                            ".sh" => "Скрипт bash|*.sh|Все файлы|*.*",
                            ".zip" => "ZIP|*.zip|Все файлы|*.*",
                            _ => "Все файлы|*.*",
                        },
                    };
                    if (dlg.ShowDialog(owner) == DialogResult.OK) { e.ResultFilePath = dlg.FileName; e.Handled = true; }
                    else e.Cancel = true;
                }
                finally { deferral.Complete(); }
            });
        };
    }

    public static void OpenExternal(string url)
    {
        if (Uri.TryCreate(url, UriKind.Absolute, out var u) && (u.Scheme == "https" || u.Scheme == "http") && u.Host != AppHost)
            Process.Start(new ProcessStartInfo(u.AbsoluteUri) { UseShellExecute = true });
    }
}
