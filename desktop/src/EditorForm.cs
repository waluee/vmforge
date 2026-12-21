using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace VMForge.Desktop;

/// <summary>
/// Отдельное окно редактора пресетов — это интерфейс VMForge (тот же, что в браузере).
/// Он сохраняет проект в localStorage общего профиля WebView2, поэтому пресеты хранятся в самой программе
/// и сразу видны в главном окне.
/// </summary>
public sealed class EditorForm : Form
{
    readonly WebView2 web;
    readonly Settings S;

    public EditorForm(CoreWebView2Environment env, Settings s, string hash)
    {
        S = s;
        Text = "VMForge — редактор пресетов";
        BackColor = Color.FromArgb(14, 18, 23);
        Size = new Size(1360, 900);
        MinimumSize = new Size(900, 600);
        StartPosition = FormStartPosition.CenterScreen;
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { /* без значка */ }
        if (S.EditorBounds is { Length: 4 })
        {
            var r = new Rectangle(S.EditorBounds[0], S.EditorBounds[1], S.EditorBounds[2], S.EditorBounds[3]);
            if (Screen.AllScreens.Any(sc => sc.WorkingArea.IntersectsWith(r))) { StartPosition = FormStartPosition.Manual; Bounds = r; }
        }

        web = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = BackColor };
        Controls.Add(web);

        Load += async (_, _) =>
        {
            await web.EnsureCoreWebView2Async(env);
            WebHost.Setup(web.CoreWebView2, env, this);
            web.CoreWebView2.Navigate(WebHost.AppOrigin + "/editor/index.html" + hash);
        };
        FormClosing += (_, _) =>
        {
            var b = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            S.EditorBounds = new[] { b.X, b.Y, b.Width, b.Height };
            S.Save();
        };
    }

    public void Open(string hash)
    {
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Activate();
        if (!string.IsNullOrEmpty(hash) && web.CoreWebView2 != null)
            _ = web.CoreWebView2.ExecuteScriptAsync("location.hash = " + JsonSerializer.Serialize(hash));
    }
}
