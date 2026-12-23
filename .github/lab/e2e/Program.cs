using System.Net.Sockets; using System.Text; using System.Text.Json; using VMForge.Desktop;
// Полный путь пользователя на настоящем движке: образ → sysprep → клон → первый запуск → агент.
var spec = JsonDocument.Parse(File.ReadAllText(args[0])).RootElement; var outDir = args[1]; Directory.CreateDirectory(outDir);
var S = new Settings { QemuDir = args[2], LibraryDir = args[3] };
void L(string s) => Console.WriteLine($"{DateTime.Now:HH:mm:ss} {s}");
Engine e = null!;
e = new Engine(S, (n, d) => { if (n is not ("library" or "job")) L($"event {n} {JsonSerializer.Serialize(d)}"); if (n == "autoRestart") _ = e.Start(JsonSerializer.SerializeToElement(d).GetProperty("id").GetString()!, default); });
async Task Shot(string id, string name) { try { var r = e.Run(id); if (r?.Qmp != null) await r.Qmp.Exec("screendump", new { filename = Path.Combine(outDir, name + ".png"), format = "png" }); } catch (Exception x) { L("shot: " + x.Message); } }
string Qga(int port, string json) { using var c = new TcpClient("127.0.0.1", port); var s = c.GetStream(); s.ReadTimeout = 15000; s.Write(Encoding.UTF8.GetBytes(json + "\n")); return new StreamReader(s).ReadLine() ?? ""; }
var t = await e.CreateTemplate(spec.GetProperty("tpl")); var t0 = DateTime.Now;
var run = await e.Start(t.Id, default); L($"install accel={run.Accel}");
long seen = 0; var moved = DateTime.Now;
for (int i = 0; e.IsRunning(t.Id); i++) {
  var len = new FileInfo(t.Disk).Length; if (len != seen) { seen = len; moved = DateTime.Now; }
  if ((DateTime.Now - t0).TotalMinutes > 100 || (DateTime.Now - moved).TotalMinutes > 20) { L("TIMEOUT install"); try { Log.Export(Path.Combine(outDir, "log.zip"), e, "lab"); } catch { } await Shot(t.Id, "timeout"); await e.Action(t.Id, "poweroff"); return 1; }
  if (i % 4 == 0) { L($"install {(int)(DateTime.Now - t0).TotalMinutes} мин, диск {new FileInfo(t.Disk).Length >> 20} МБ"); await Shot(t.Id, $"i{i / 4:000}"); }
  await Task.Delay(15000);
}
await Task.Delay(3000); t = e.Get(t.Id); L($"template state={t.State} за {(DateTime.Now - t0).TotalMinutes:F0} мин"); if (t.State != "ready") return 2;
var v = await e.CreateVm(spec.GetProperty("vm"), t.Id); t0 = DateTime.Now; int rc = 3;
await e.Start(v.Id, spec.GetProperty("gw")); L("vm started");
while ((DateTime.Now - t0).TotalMinutes < 30) {
  await Task.Delay(20000); await Shot(v.Id, $"v{(int)(DateTime.Now - t0).TotalSeconds:0000}");
  L("vm " + JsonSerializer.Serialize(new { run = e.Run(v.Id)?.Status, pending = e.Get(v.Id).Pending }) + " gw " + JsonSerializer.Serialize(e.Gw.View()));
  var r = e.Run(v.Id); if (r == null || e.Get(v.Id).Pending) continue;
  try { var h = Qga(r.Info.QgaPort, "{\"execute\":\"guest-get-host-name\"}"); L("agent " + h); L("net " + Qga(r.Info.QgaPort, "{\"execute\":\"guest-network-get-interfaces\"}"));
    if (h.Contains(v.Hostname, StringComparison.OrdinalIgnoreCase)) { rc = 0; await Shot(v.Id, "final"); break; } } catch (Exception x) { L("agent: " + x.Message); }
}
if (rc == 0) {
  rc = 5; var pid = e.Run(v.Id)!.Info.Pid; Qga(e.Run(v.Id)!.Info.QgaPort, "{\"execute\":\"guest-ping\"}");
  try { using var c = new TcpClient("127.0.0.1", e.Run(v.Id)!.Info.QgaPort); c.GetStream().Write(Encoding.UTF8.GetBytes("{\"execute\":\"guest-shutdown\",\"arguments\":{\"mode\":\"reboot\"}}\n")); await Task.Delay(3000); } catch (Exception x) { L("reboot: " + x.Message); }
  for (int i = 0; i < 24; i++) { await Task.Delay(10000); var r = e.Run(v.Id); if (r == null || r.Info.Pid == pid) continue;
    try { var h = Qga(r.Info.QgaPort, "{\"execute\":\"guest-get-host-name\"}"); L("agent after reboot " + h); if (h.Contains(v.Hostname, StringComparison.OrdinalIgnoreCase)) { rc = 0; await Shot(v.Id, "rebooted"); break; } } catch (Exception x) { L("agent: " + x.Message); } }
}
L("rc " + rc); File.WriteAllText(Path.Combine(outDir, "gw-console.txt"), e.Gw.ConsoleText(600));
try { Log.Export(Path.Combine(outDir, "log.zip"), e, "lab"); } catch (Exception x) { L("export " + x); rc = 4; }
await e.ShutdownAll(true, 5000); return rc;
