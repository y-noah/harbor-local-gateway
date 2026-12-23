import {readFileSync,readdirSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=path.dirname(fileURLToPath(import.meta.url));
function bundle(baseUrl){const files={};function collect(dir){for(const entry of readdirSync(path.join(root,dir),{withFileTypes:true})){const rel=path.posix.join(dir,entry.name);if(entry.isDirectory())collect(rel);else files[rel]=readFileSync(path.join(root,rel)).toString('base64');}}
 for(const name of ['core.mjs','client-probe.mjs','runtime.mjs','credential-helper.ps1','image-wrapper.mjs','quota-hook.mjs','task-hook.mjs','model-profile-contract.mjs','model-profile-LICENSE.txt'])files[name]=readFileSync(path.join(root,name)).toString('base64');collect('vendor');files['image-mcp.mjs']=readFileSync(path.join(root,'..','image-mcp.mjs')).toString('base64');files['settings.json']=Buffer.from(JSON.stringify({baseUrl})).toString('base64');return Buffer.from(JSON.stringify(files)).toString('base64');}
function windowsSetup(payload,wslScript){return String.raw`# Harbor Codex setup; contains no employee Key.
param([switch]$LegacyLocalCatalog,[string]$Restore)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Write-Host '正在配置 Harbor…'
$stage = Join-Path ([IO.Path]::GetTempPath()) ('harbor-setup-' + [Guid]::NewGuid().ToString('N'))
$originalConsoleMode = $null
try {
  if ($env:HARBOR_SETUP_BAT) {
    try {
      $definition = 'using System; using System.Runtime.InteropServices; public static class HarborSetupConsole { [DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int n); [DllImport("kernel32.dll")] public static extern bool GetConsoleMode(IntPtr input, out uint mode); [DllImport("kernel32.dll")] public static extern bool SetConsoleMode(IntPtr input, uint mode); }'
      Add-Type -TypeDefinition $definition
      $consoleInput = [HarborSetupConsole]::GetStdHandle(-10)
      [uint32]$currentMode = 0
      if ([HarborSetupConsole]::GetConsoleMode($consoleInput,[ref]$currentMode)) {
        [uint32]$setupMode = ($currentMode -bor 128) -band 4294967231
        if ([HarborSetupConsole]::SetConsoleMode($consoleInput,$setupMode)) { $originalConsoleMode = $currentMode }
      }
    } catch {}
  }
  if (-not [Environment]::Is64BitOperatingSystem -or $env:PROCESSOR_ARCHITECTURE -notmatch 'AMD64') { throw 'Windows x64 is required.' }
  New-Item -ItemType Directory -Path $stage | Out-Null
  $acl = New-Object Security.AccessControl.DirectorySecurity
  $acl.SetAccessRuleProtection($true,$false)
  $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule([Security.Principal.WindowsIdentity]::GetCurrent().User,'FullControl','ContainerInherit,ObjectInherit','None','Allow')))
  Set-Acl -LiteralPath $stage -AclObject $acl
  ${wslScript?windowsTargetSelection(wslScript):''}
  $node = $null
  $installed = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($installed) { $v = & $installed.Source --version; if ($LASTEXITCODE -eq 0 -and $v -match '^v24\.') { $node = $installed.Source } }
  if (-not $node) {
    $runtime = Join-Path $env:LOCALAPPDATA 'Harbor\runtime\node-v24.21.0-win-x64'
    $cached = Join-Path $runtime 'node.exe'
    if (Test-Path -LiteralPath $cached) { $v = & $cached --version; if ($LASTEXITCODE -eq 0 -and $v -eq 'v24.21.0') { $node = $cached } }
    if (-not $node) {
      $zip = Join-Path $stage 'node.zip'
      Add-Type -AssemblyName System.Net.Http
      $http = New-Object Net.Http.HttpClient
      $http.Timeout = [TimeSpan]::FromMinutes(3)
      try {
        $response = $http.GetAsync('https://nodejs.org/dist/v24.21.0/node-v24.21.0-win-x64.zip',[Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
        $response.EnsureSuccessStatusCode() | Out-Null
        $source = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
        $target = [IO.File]::Open($zip,[IO.FileMode]::CreateNew)
        try { $buffer = New-Object byte[] 65536; $total = 0; $deadline = [DateTime]::UtcNow.AddMinutes(3); while ($true) { $read=$source.ReadAsync($buffer,0,$buffer.Length); if (-not $read.Wait(30000)) { throw 'Runtime download timed out.' }; $count=$read.Result; if ($count -eq 0) { break }; $total += $count; if ($total -gt 104857600 -or [DateTime]::UtcNow -gt $deadline) { throw 'Runtime download exceeded budget.' }; $target.Write($buffer,0,$count) } } finally { $target.Dispose(); $source.Dispose(); $response.Dispose() }
      } finally { $http.Dispose() }
      if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne '158f7685b44de51f6c0df1d153526cbcd3e1bc739a8dfc607721cef75de9e541') { throw 'Node.js checksum mismatch.' }
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      $archive=[IO.Compression.ZipFile]::OpenRead($zip)
      try { $size=0; foreach ($entry in $archive.Entries) { $size += $entry.Length; if ($size -gt 536870912 -or $entry.FullName -notmatch '^node-v24\.21\.0-win-x64/' -or $entry.FullName -match '(^|/)\.\.(/|$)|\\|:') { throw 'Unsafe runtime archive.' } } } finally { $archive.Dispose() }
      $unpack=Join-Path $stage 'runtime'
      Expand-Archive -LiteralPath $zip -DestinationPath $unpack
      $parent=Split-Path -Parent $runtime
      New-Item -ItemType Directory -Force -Path $parent | Out-Null
      if (Test-Path -LiteralPath $runtime) { throw 'Existing runtime cannot be reused; original configuration was not changed.' }
      Move-Item -LiteralPath (Join-Path $unpack 'node-v24.21.0-win-x64') -Destination $runtime
      $node=Join-Path $runtime 'node.exe'
    }
  }
  $package = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')) | ConvertFrom-Json
  foreach ($file in $package.PSObject.Properties) {
    $dest=Join-Path $stage $file.Name
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest) | Out-Null
    [IO.File]::WriteAllBytes($dest,[Convert]::FromBase64String($file.Value))
  }
  $runtimeArgs = @((Join-Path $stage 'runtime.mjs'))
  if ($LegacyLocalCatalog) { $runtimeArgs += '--legacy-local-catalog' }
  if ($Restore) { $runtimeArgs += @('--restore',$Restore) }
  & $node @runtimeArgs
  if ($LASTEXITCODE -ne 0) { throw 'Setup did not complete; existing configuration was retained.' }
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
finally {
  if ($null -ne $originalConsoleMode) { [HarborSetupConsole]::SetConsoleMode($consoleInput,$originalConsoleMode) | Out-Null }
  if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Force -Recurse }
}
`;
}
function windowsTargetSelection(script){
 return String.raw`$choice = Read-Host '配置哪个 Codex？ [1] Windows（默认） [2] WSL'
  if ($choice -eq '2') {
    $wsl = Join-Path $env:SystemRoot 'System32\wsl.exe'
    $names = @(& $wsl --list --quiet | ForEach-Object { ($_ -replace '\x00','').Trim() } | Where-Object { $_ })
    if ($LASTEXITCODE -ne 0 -or !$names.Count) { throw '未找到已安装的 WSL 发行版' }
    $index = 0
    if ($names.Count -gt 1) {
      for ($i=0; $i -lt $names.Count; $i++) { Write-Host ($i+1) $names[$i] }
      $number = 0
      if (![int]::TryParse((Read-Host '输入目标发行版编号'),[ref]$number) -or $number -lt 1 -or $number -gt $names.Count) { throw '无效的发行版编号' }
      $index = $number - 1
    }
    $target = $names[$index]
    Write-Host "正在配置 WSL 发行版 $target 的 Codex CLI"
    $local = Join-Path $stage 'harbor-wsl-setup.sh'
    [IO.File]::WriteAllBytes($local,[Convert]::FromBase64String('${Buffer.from(script).toString('base64')}'))
    $linux = & $wsl -d $target --exec wslpath -a $local
    if ($LASTEXITCODE -ne 0 -or !$linux) { throw '无法从所选 WSL 发行版访问接入脚本' }
    & $wsl -d $target --exec bash $linux
    if ($LASTEXITCODE -ne 0) { throw 'WSL 接入未完成，请查看上方提示' }
    return
  }
  if ($choice -and $choice -ne '1') { throw '请选择 Windows 或 WSL' }`;
}
function windowsLauncher(script){
 const marker=':HARBOR_POWERSHELL';
 const launcher=String.raw`@echo off
setlocal DisableDelayedExpansion
set "HARBOR_SETUP_BAT=%~f0"
set "PSModulePath="
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; $file=[IO.File]::ReadAllText($env:HARBOR_SETUP_BAT); $marker=[regex]::Match($file,'(?m)^:HARBOR_POWERSHELL\r?$'); if (!$marker.Success) { throw 'Harbor setup payload missing.' }; & ([scriptblock]::Create($file.Substring($marker.Index+$marker.Length)))"
set "harbor_status=%ERRORLEVEL%"
echo.
pause
exit /b %harbor_status%
${marker}
`;
 return (launcher+script).replace(/\r?\n/g,'\r\n');
}
export function renderSetupScript({platform='windows',baseUrl}){
 const u=new URL(baseUrl);if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.search||u.hash)throw Error('invalid_setup_base_url');const payload=bundle(u.href.replace(/\/+$/,''));
 if(platform==='windows')return windowsSetup(payload);
 if(platform==='bat')return windowsLauncher(windowsSetup(payload,wslSetup(payload)));
 if(platform==='wsl')return wslSetup(payload);
 throw Error('unsupported_setup_platform');
}
function wslSetup(payload){return String.raw`#!/usr/bin/env bash
set -euo pipefail
umask 077
if [[ "$(uname -m)" != x86_64 || -z "${'$'}{WSL_DISTRO_NAME:-}" ]]; then echo 'This script requires WSL x64 with Windows PowerShell interop.' >&2; exit 1; fi
echo '正在配置 Harbor…'
# BAT launches a non-interactive shell, so npm shims installed by nvm may
# be missing from PATH even when Codex works in the user's usual terminal.
if ! command -v codex >/dev/null 2>&1; then
  nvm_init="${'$'}{NVM_DIR:-$HOME/.nvm}/nvm.sh"
  if [[ -r "$nvm_init" ]]; then
    codex_bin=$(set +eu; . "$nvm_init" >/dev/null 2>&1; command -v codex) || codex_bin=''
    if [[ -x "$codex_bin" ]]; then export PATH="$(dirname "$codex_bin"):$PATH"; fi
  fi
fi
if ! command -v codex >/dev/null 2>&1; then
  echo '所选 WSL 发行版找不到 Codex CLI。请在该发行版中确认 codex --version 可以运行。' >&2
  exit 1
fi
stage=$(mktemp -d -t harbor-setup-XXXXXXXX)
trap 'rm -rf -- "$stage"' EXIT
node_bin=''
if command -v node >/dev/null 2>&1 && [[ "$(node --version)" == v24.* ]]; then node_bin=$(command -v node); fi
if [[ -z "$node_bin" ]]; then
  runtime="${'$'}{XDG_DATA_HOME:-$HOME/.local/share}/harbor/runtime/node-v24.21.0-linux-x64"
  if [[ -x "$runtime/bin/node" && "$("$runtime/bin/node" --version)" == v24.21.0 ]]; then node_bin="$runtime/bin/node"; else
    curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --max-time 180 --max-filesize 104857600 'https://nodejs.org/dist/v24.21.0/node-v24.21.0-linux-x64.tar.xz' -o "$stage/node.tar.xz"
    echo 'fd8e59d5a511510f6a298afb548f18c7d2b1be404d8b4a27d94fbe49f56cb2d6  '"$stage/node.tar.xz" | sha256sum --check --status
    tar -tf "$stage/node.tar.xz" | awk '$0 !~ /^node-v24[.]21[.]0-linux-x64\// || $0 ~ /(^|\/)\.\.(\/|$)/ { bad=1 } END { exit bad }'
    mkdir "$stage/unpack"
    tar -xf "$stage/node.tar.xz" -C "$stage/unpack"
    mkdir -p "$(dirname "$runtime")"
    if [[ -e "$runtime" ]]; then echo 'Existing runtime cannot be reused; original configuration was not changed.' >&2; exit 1; fi
    mv -- "$stage/unpack/node-v24.21.0-linux-x64" "$runtime"
    node_bin="$runtime/bin/node"
  fi
fi
printf '%s' '${payload}' | base64 -d > "$stage/bundle.json"
"$node_bin" --input-type=module - "$stage" <<'HARBOR_UNPACK'
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import path from 'node:path';
const dir=process.argv[2],files=JSON.parse(readFileSync(path.join(dir,'bundle.json'),'utf8'));
for(const [name,data] of Object.entries(files)){const file=path.join(dir,name);if(!file.startsWith(dir+path.sep))throw Error('Unsafe bundle path');mkdirSync(path.dirname(file),{recursive:true,mode:0o700});writeFileSync(file,Buffer.from(data,'base64'),{mode:0o600,flag:'wx'});}
HARBOR_UNPACK
"$node_bin" "$stage/runtime.mjs" "$@"
`;
}
