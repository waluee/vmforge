using System.Net;
using System.Net.Security;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;

namespace VMForge.Desktop;

public sealed class PveException : Exception
{
    /// <summary>HTTP-код; -1 — нужен вход (пароль неизвестен).</summary>
    public int Status { get; }
    public PveException(string message, int status = 0) : base(message) { Status = status; }
}

public sealed class CertUntrustedException : Exception
{
    public string Fingerprint { get; }
    public CertUntrustedException(string fp) : base("Сертификат сервера не подтверждён") { Fingerprint = fp; }
}

/// <summary>Клиент Proxmox VE API (тикет + CSRF). Самоподписанный сертификат принимается только с подтверждённым отпечатком SHA-256.</summary>
public sealed class Pve
{
    readonly Settings S;
    readonly HttpClient http;
    string seenFingerprint;
    string password;
    DateTime ticketAt;

    public string Ticket { get; private set; }
    public string Csrf { get; private set; }
    public string UserName { get; private set; }
    public bool LoggedIn => Ticket != null;
    /// <summary>Сертификат сервера не доверен системой (самоподписанный) — браузеру нужен «прогрев».</summary>
    public bool SelfSigned { get; private set; }

    public string Origin => S.Port == 443 ? $"https://{S.Host}" : $"https://{S.Host}:{S.Port}";

    public Pve(Settings settings)
    {
        S = settings;
        var handler = new HttpClientHandler
        {
            UseCookies = false,
            ServerCertificateCustomValidationCallback = (req, cert, chain, errors) =>
            {
                seenFingerprint = cert == null ? "" : Fingerprint(cert);
                if (errors == SslPolicyErrors.None) { SelfSigned = false; return true; }
                SelfSigned = true;
                return S.CertFingerprint.Length > 0 && string.Equals(seenFingerprint, S.CertFingerprint, StringComparison.OrdinalIgnoreCase);
            },
        };
        http = new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(60) };
    }

    public static string Fingerprint(X509Certificate2 cert) =>
        string.Join(":", SHA256.HashData(cert.RawData).Select(b => b.ToString("X2")));

    public void Logout() { Ticket = null; Csrf = null; password = null; }

    public void Forget() { Logout(); }

    public bool HasPassword => !string.IsNullOrEmpty(password);

    public async Task Login(string pw)
    {
        if (string.IsNullOrWhiteSpace(S.Host)) throw new PveException("Укажите адрес сервера Proxmox в настройках", -1);
        if (string.IsNullOrEmpty(pw)) throw new PveException("Нужен пароль", -1);
        Ticket = null;
        var body = new FormUrlEncodedContent(new Dictionary<string, string> { ["username"] = S.User, ["password"] = pw });
        var r = await Send(() => new HttpRequestMessage(HttpMethod.Post, Origin + "/api2/json/access/ticket") { Content = body });
        var text = await r.Content.ReadAsStringAsync();
        if (r.StatusCode == HttpStatusCode.Unauthorized) throw new PveException("Неверный пользователь или пароль", 401);
        if (!r.IsSuccessStatusCode) throw new PveException(ErrorText(r, text), (int)r.StatusCode);
        using var doc = JsonDocument.Parse(text);
        var data = doc.RootElement.GetProperty("data");
        if (data.ValueKind != JsonValueKind.Object || !data.TryGetProperty("ticket", out var t))
            throw new PveException("Неверный пользователь или пароль", 401);
        if (data.TryGetProperty("NeedTFA", out var tfa) && tfa.ValueKind != JsonValueKind.Null && tfa.ToString() != "0")
            throw new PveException("У пользователя включена двухфакторная аутентификация — она пока не поддерживается. Создайте в Proxmox отдельного пользователя без 2FA с правами на ВМ.");
        Ticket = t.GetString();
        Csrf = data.GetProperty("CSRFPreventionToken").GetString();
        UserName = data.TryGetProperty("username", out var u) ? u.GetString() : S.User;
        password = pw;
        ticketAt = DateTime.UtcNow;
    }

    async Task<HttpResponseMessage> Send(Func<HttpRequestMessage> make)
    {
        try { return await http.SendAsync(make()); }
        catch (HttpRequestException e) when (e.InnerException is AuthenticationException || e.HttpRequestError == HttpRequestError.SecureConnectionError)
        {
            if (!string.IsNullOrEmpty(seenFingerprint) && !string.Equals(seenFingerprint, S.CertFingerprint, StringComparison.OrdinalIgnoreCase))
                throw new CertUntrustedException(seenFingerprint);
            throw new PveException("Ошибка TLS-соединения с сервером: " + e.Message);
        }
        catch (HttpRequestException e) { throw new PveException($"Сервер {S.Host}:{S.Port} недоступен: {e.Message}"); }
        catch (TaskCanceledException) { throw new PveException($"Сервер {S.Host}:{S.Port} не отвечает"); }
    }

    /// <summary>Свежий тикет: Proxmox выдаёт его на 2 часа, обновляем через час.</summary>
    public async Task EnsureTicket()
    {
        if (Ticket != null && DateTime.UtcNow - ticketAt < TimeSpan.FromMinutes(60)) return;
        if (!HasPassword) throw new PveException("Нужно войти на сервер", -1);
        await Login(password);
    }

    public async Task<JsonElement> Call(HttpMethod method, string path, object body = null, bool retry = true)
    {
        await EnsureTicket();
        var r = await Send(() =>
        {
            var req = new HttpRequestMessage(method, Origin + "/api2/json" + path);
            req.Headers.TryAddWithoutValidation("Cookie", "PVEAuthCookie=" + Ticket);
            if (method != HttpMethod.Get) req.Headers.TryAddWithoutValidation("CSRFPreventionToken", Csrf);
            if (body != null) req.Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
            return req;
        });
        var text = await r.Content.ReadAsStringAsync();
        if (r.StatusCode == HttpStatusCode.Unauthorized && retry && HasPassword)
        {
            Ticket = null;
            return await Call(method, path, body, false);
        }
        if (!r.IsSuccessStatusCode) throw new PveException(ErrorText(r, text), (int)r.StatusCode);
        using var doc = JsonDocument.Parse(text);
        return doc.RootElement.TryGetProperty("data", out var d) ? d.Clone() : default;
    }

    public Task<JsonElement> Get(string path) => Call(HttpMethod.Get, path);
    public Task<JsonElement> Post(string path, object body = null) => Call(HttpMethod.Post, path, body ?? new { });

    static string ErrorText(HttpResponseMessage r, string body)
    {
        var msg = r.ReasonPhrase ?? r.StatusCode.ToString();
        try
        {
            using var doc = JsonDocument.Parse(body);
            if (doc.RootElement.TryGetProperty("errors", out var errs) && errs.ValueKind == JsonValueKind.Object)
                msg += ": " + string.Join("; ", errs.EnumerateObject().Select(p => $"{p.Name} — {p.Value}"));
            else if (doc.RootElement.TryGetProperty("message", out var m)) msg += ": " + m.GetString();
        }
        catch { /* тело не JSON */ }
        return $"Proxmox: {msg.Trim()}";
    }

    /// <summary>Ждёт завершения задачи (UPID). Бросает исключение, если задача завершилась с ошибкой.</summary>
    public async Task WaitTask(string node, string upid, int timeoutSec = 180)
    {
        var until = DateTime.UtcNow.AddSeconds(timeoutSec);
        while (DateTime.UtcNow < until)
        {
            var st = await Get($"/nodes/{Esc(node)}/tasks/{Uri.EscapeDataString(upid)}/status");
            if (st.GetProperty("status").GetString() == "stopped")
            {
                var exit = st.TryGetProperty("exitstatus", out var e) ? e.GetString() : "OK";
                if (exit != "OK") throw new PveException("Задача Proxmox завершилась с ошибкой: " + exit);
                return;
            }
            await Task.Delay(700);
        }
        throw new PveException("Задача Proxmox выполняется слишком долго — проверьте её в веб-интерфейсе");
    }

    public static string Esc(string s) => Uri.EscapeDataString(s ?? "");
    public static string Vm(string node, int vmid) => $"/nodes/{Esc(node)}/qemu/{vmid}";

    public static string Str(JsonElement e, string name)
    {
        if (!e.TryGetProperty(name, out var v)) return null;
        return v.ValueKind == JsonValueKind.String ? v.GetString() : v.ToString();
    }
}
