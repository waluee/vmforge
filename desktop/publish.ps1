# Сборка VMForge Desktop в один файл VMForge.exe (Windows x64, .NET встроен — ставить ничего не нужно).
# Требуется .NET 10 SDK:  winget install Microsoft.DotNet.SDK.10
# Запуск из корня репозитория:  powershell -ExecutionPolicy Bypass -File .\desktop\publish.ps1
param([string]$Out = (Join-Path $PSScriptRoot 'publish'))
$ErrorActionPreference = 'Stop'
# Сначала обновляем встроенный редактор (js/templates.js, dist/vmforge.html).
& (Join-Path $PSScriptRoot '..\build.ps1')
$proj = Join-Path $PSScriptRoot 'VMForge.Desktop.csproj'
dotnet publish $proj -c Release -r win-x64 --self-contained `
  -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:EnableCompressionInSingleFile=true `
  -p:DebugType=none -p:GenerateDocumentationFile=false -o $Out
if ($LASTEXITCODE -ne 0) { throw "dotnet publish завершился с ошибкой $LASTEXITCODE" }
Get-ChildItem $Out -Filter *.xml | Remove-Item
Write-Host "Готово: $(Join-Path $Out 'VMForge.exe')"
