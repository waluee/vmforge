# VMForge — сборка.
#  1) Упаковывает templates\* в js\templates.js (нужно после правки шаблонов).
#  2) Собирает dist\vmforge.html — один самодостаточный файл со всем внутри.
# Запуск: powershell -ExecutionPolicy Bypass -File build.ps1
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$utf8 = New-Object System.Text.UTF8Encoding($false)

function ConvertTo-JsString([string]$s) {
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  foreach ($ch in $s.ToCharArray()) {
    switch ($ch) {
      '"'  { [void]$sb.Append('\"') }
      '\'  { [void]$sb.Append('\\') }
      "`n" { [void]$sb.Append('\n') }
      "`r" { }
      "`t" { [void]$sb.Append('\t') }
      '<'  { [void]$sb.Append('<') }
      default {
        if ([int]$ch -lt 32 -or [int]$ch -eq 0x2028 -or [int]$ch -eq 0x2029) { [void]$sb.AppendFormat('\u{0:x4}', [int]$ch) }
        else { [void]$sb.Append($ch) }
      }
    }
  }
  [void]$sb.Append('"')
  $sb.ToString()
}

$lines = @('// Сгенерировано build.ps1 из папки templates — не редактируйте вручную.', "'use strict';", 'const VMF_TEMPLATES = {')
Get-ChildItem (Join-Path $root 'templates') -File | Sort-Object Name | ForEach-Object {
  $text = [IO.File]::ReadAllText($_.FullName, $utf8)
  $lines += "  $(ConvertTo-JsString $_.BaseName): $(ConvertTo-JsString $text),"
}
$lines += '};'
[IO.File]::WriteAllText((Join-Path $root 'js\templates.js'), ($lines -join "`n") + "`n", $utf8)
Write-Host 'js\templates.js обновлён'

# Самодостаточный HTML
$html = [IO.File]::ReadAllText((Join-Path $root 'index.html'), $utf8)
$html = [regex]::Replace($html, '<link rel="stylesheet" href="([^"]+)">', {
  param($m) "<style>`n" + [IO.File]::ReadAllText((Join-Path $root $m.Groups[1].Value), $utf8) + "`n</style>"
})
$html = [regex]::Replace($html, '<script src="([^"]+)"></script>', {
  param($m) "<script>`n" + [IO.File]::ReadAllText((Join-Path $root $m.Groups[1].Value), $utf8) + "`n</script>"
})
New-Item (Join-Path $root 'dist') -ItemType Directory -Force | Out-Null
[IO.File]::WriteAllText((Join-Path $root 'dist\vmforge.html'), $html, $utf8)
Write-Host 'dist\vmforge.html собран'
