using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace VMForge.Desktop;

/// <summary>Соединение с QEMU Guest Agent. Канал у машины один, поэтому обращения идут по очереди.</summary>
public sealed class Qga : IDisposable
{
    readonly TcpClient tcp = new();
    StreamReader rd; StreamWriter wr; SemaphoreSlim gate;

    public static async Task<Qga> Open(Running run, int waitMs = 5000)
    {
        var q = new Qga();
        await run.QgaGate.WaitAsync();
        q.gate = run.QgaGate;
        try
        {
            await q.tcp.ConnectAsync(IPAddress.Loopback, run.Info.QgaPort);
            var s = q.tcp.GetStream();
            q.rd = new StreamReader(s, new UTF8Encoding(false));
            q.wr = new StreamWriter(s, new UTF8Encoding(false)) { AutoFlush = true, NewLine = "\n" };
            // guest-sync: отбросить хвосты прошлых сессий
            var id = Random.Shared.Next(1, int.MaxValue);
            var t = Sync();
            _ = t.ContinueWith(x => x.Exception, TaskContinuationOptions.OnlyOnFaulted);
            if (await Task.WhenAny(t, Task.Delay(waitMs)) != t) throw new TimeoutException();
            await t;
            return q;

            async Task Sync()
            {
                var r = await q.Call("guest-sync", new { id });
                while (r is not JsonValue v || !v.TryGetValue<long>(out var got) || got != id) r = await q.ReadReturn();
            }
        }
        catch (Exception e)
        {
            q.Dispose();
            if (e is VmfException) throw;
            throw new VmfException("Агент в ВМ не отвечает. Нужен QEMU Guest Agent (пункт «QEMU Guest Agent» в настройках образа).");
        }
    }

    async Task<JsonNode> ReadReturn()
    {
        while (true)
        {
            var line = await rd.ReadLineAsync() ?? throw new VmfException("Агент закрыл соединение");
            line = line.Trim('\xff', '\ufffd', ' ', '\r');
            if (line.Length == 0) continue;
            JsonNode n;
            try { n = JsonNode.Parse(line); } catch { continue; }
            if (n is not JsonObject o) continue;
            if (o["error"] is JsonNode e) throw new VmfException("Агент: " + (e["desc"]?.GetValue<string>() ?? "ошибка"));
            if (o.ContainsKey("return")) return o["return"];
        }
    }

    public async Task<JsonNode> Call(string cmd, object args = null)
    {
        await Send(cmd, args);
        return await ReadReturn();
    }

    /// <summary>Команда без ответа: выключение и гибернация ответ не присылают.</summary>
    public Task Send(string cmd, object args = null)
    {
        var msg = new Dictionary<string, object> { ["execute"] = cmd };
        if (args != null) msg["arguments"] = args;
        return wr.WriteLineAsync(JsonSerializer.Serialize(msg));
    }

    /// <summary>Выполнить PowerShell от имени SYSTEM и вернуть вывод.</summary>
    public async Task<(int code, string text)> Shell(string script, int timeoutMs = 60000)
    {
        // длинный сценарий не помещается в командную строку, поэтому передаётся на вход powershell
        var pid = await Call("guest-exec", new Dictionary<string, object>
        {
            ["path"] = "powershell.exe",
            ["arg"] = new[] { "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "[Console]::InputEncoding=[Text.Encoding]::UTF8;[Console]::OutputEncoding=[Text.Encoding]::UTF8;& ([scriptblock]::Create([Console]::In.ReadToEnd()))" },
            ["input-data"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(script)),
            ["capture-output"] = true,
        });
        var id = pid?["pid"]?.GetValue<long>() ?? 0;
        var sw = System.Diagnostics.Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < timeoutMs)
        {
            var st = await Call("guest-exec-status", new { pid = id });
            if (st?["exited"]?.GetValue<bool>() == true)
            {
                string Text(string k) => st[k]?.GetValue<string>() is { } b ? Encoding.UTF8.GetString(Convert.FromBase64String(b)) : "";
                return (st["exitcode"]?.GetValue<int>() ?? -1, (Text("out-data") + Text("err-data")).Trim());
            }
            await Task.Delay(200);
        }
        throw new VmfException("Команда в ВМ не завершилась вовремя");
    }

    public async Task Write(string target, Stream src, Action<int> wrote = null)
    {
        var h = (await Call("guest-file-open", new Dictionary<string, object> { ["path"] = target, ["mode"] = "wb" }))!.GetValue<long>();
        try
        {
            var buf = new byte[48 * 1024]; int n;
            while ((n = await src.ReadAsync(buf)) > 0)
            {
                await Call("guest-file-write", new Dictionary<string, object> { ["handle"] = h, ["buf-b64"] = Convert.ToBase64String(buf, 0, n) });
                wrote?.Invoke(n);
            }
        }
        finally { try { await Call("guest-file-close", new { handle = h }); } catch { } }
    }

    public void Dispose()
    {
        tcp.Dispose();
        var g = Interlocked.Exchange(ref gate, null);
        g?.Release();
    }
}
