using System.Diagnostics;
using System.Text;
using System.Text.RegularExpressions;

namespace VMForge.Desktop;

/// <summary>
/// Развёртывание пресетов: установщик VMForge копируется на сервер по scp и запускается по ssh
/// в отдельном окне консоли (пароль SSH и вопросы установщика — там же). Нужен OpenSSH-клиент Windows.
/// </summary>
static class Deploy
{
    public static void Run(Settings s, string script, string mode, IEnumerable<int> ids)
    {
        if (string.IsNullOrWhiteSpace(s.Host)) throw new PveException("Укажите адрес сервера в настройках");
        if (string.IsNullOrEmpty(script) || !script.StartsWith("#!")) throw new PveException("Установщик не сгенерирован");
        if (!Regex.IsMatch(s.Host, @"^[A-Za-z0-9.\-:\[\]]+$")) throw new PveException("Недопустимый адрес сервера");
        if (!Regex.IsMatch(s.SshUser ?? "", @"^[A-Za-z0-9._\-]+$")) throw new PveException("Недопустимое имя пользователя SSH");

        var ssh = Path.Combine(Environment.SystemDirectory, "OpenSSH", "ssh.exe");
        if (!File.Exists(ssh)) throw new PveException("Не найден OpenSSH-клиент Windows. Установите его: Параметры → Система → Дополнительные компоненты → «Клиент OpenSSH».");

        string args = mode switch
        {
            "all" => "all",
            "menu" => "",
            _ => "profile " + string.Join(" ", ids.Select(i => i.ToString())),
        };
        if (mode == "profiles" && !ids.Any()) throw new PveException("Не выбраны пресеты");

        var dir = Path.Combine(Path.GetTempPath(), "VMForge");
        Directory.CreateDirectory(dir);
        var sh = Path.Combine(dir, "vmforge-install.sh");
        File.WriteAllText(sh, script.Replace("\r\n", "\n"), new UTF8Encoding(false));

        var target = $"{s.SshUser}@{s.Host}";
        var bat = Path.Combine(dir, "deploy.cmd");
        var sb = new StringBuilder();
        sb.AppendLine("@echo off");
        sb.AppendLine("chcp 65001 >nul");
        sb.AppendLine("title VMForge - deploy");
        sb.AppendLine($"echo === Copying installer to {target} ===");
        sb.AppendLine($"scp -P {s.SshPort} \"{sh}\" {target}:vmforge-install.sh");
        sb.AppendLine("set ERR=%ERRORLEVEL%");
        sb.AppendLine($"del /q \"{sh}\" >nul 2>&1");
        sb.AppendLine("if not \"%ERR%\"==\"0\" goto fail");
        sb.AppendLine($"ssh -t -p {s.SshPort} {target} \"bash ~/vmforge-install.sh {args}\"");
        sb.AppendLine("echo.");
        sb.AppendLine("echo === Finished. Refresh the list in VMForge. You can close this window. ===");
        sb.AppendLine("goto :eof");
        sb.AppendLine(":fail");
        sb.AppendLine("echo.");
        sb.AppendLine("echo Could not copy the installer: check the server address, SSH user and password.");
        File.WriteAllText(bat, sb.ToString().Replace("\n", "\r\n").Replace("\r\r\n", "\r\n"), new UTF8Encoding(false));

        Process.Start(new ProcessStartInfo("cmd.exe", $"/k \"{bat}\"") { UseShellExecute = true, WorkingDirectory = dir });
    }
}
