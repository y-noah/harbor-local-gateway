import {readFileSync,readdirSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=path.dirname(fileURLToPath(import.meta.url));
function bundle(baseUrl){const files={};function collect(dir){for(const entry of readdirSync(path.join(root,dir),{withFileTypes:true})){const rel=path.posix.join(dir,entry.name);if(entry.isDirectory())collect(rel);else files[rel]=readFileSync(path.join(root,rel)).toString('base64');}}
 for(const name of ['core.mjs','client-probe.mjs','runtime.mjs','credential-helper.ps1','image-wrapper.mjs','model-profile-contract.mjs','model-profile-LICENSE.txt'])files[name]=readFileSync(path.join(root,name)).toString('base64');collect('vendor');files['settings.json']=Buffer.from(JSON.stringify({baseUrl})).toString('base64');return Buffer.from(JSON.stringify(files)).toString('base64');}
function windowsSetup(payload){return String.raw`# Harbor Codex setup; contains no employee Key.
param([switch]$LegacyLocalCatalog,[string]$Restore)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$stage = Join-Path ([IO.Path]::GetTempPath()) ('harbor-setup-' + [Guid]::NewGuid().ToString('N'))
try {
  if (-not [Environment]::Is64BitOperatingSystem -or $env:PROCESSOR_ARCHITECTURE -notmatch 'AMD64') { throw 'Windows x64 is required.' }
  New-Item -ItemType Directory -Path $stage | Out-Null
  $acl = New-Object Security.AccessControl.DirectorySecurity
  $acl.SetAccessRuleProtection($true,$false)
  $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule([Security.Principal.WindowsIdentity]::GetCurrent().User,'FullControl','ContainerInherit,ObjectInherit','None','Allow')))
  Set-Acl -LiteralPath $stage -AclObject $acl
  $node = $null
  $installed = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($installed) { $v = & $installed.Source --version; if ($LASTEXITCODE -eq 0 -and $v -match '^v24\.') { $node = $installed.Source } }
  if (-not $node) {
    $runtime = Join-Path $env:LOCALAPPDATA 'Harbor\runtime\node-v24.21.0-win-x64'
    $cached = Join-Path $runtime 'node.exe'
    if (Test-Path -LiteralPath $cached) { $v = & $cached --version; if ($LASTEXITCODE -eq 0 -and $v -eq 'v24.21.0') { $node = $cached } }
    if (-not $node) {
      Write-Host 'Preparing the verified Node.js runtime (no administrator rights required)...'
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
finally { if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Force -Recurse } }
`;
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
 if(platform==='bat')return windowsLauncher(windowsSetup(payload));
 if(platform==='wsl')return String.raw`#!/usr/bin/env bash
set -euo pipefail
umask 077
if [[ "$(uname -m)" != x86_64 || -z "${'$'}{WSL_DISTRO_NAME:-}" ]]; then echo 'This script requires WSL x64 with Windows PowerShell interop.' >&2; exit 1; fi
stage=$(mktemp -d -t harbor-setup-XXXXXXXX)
trap 'rm -rf -- "$stage"' EXIT
node_bin=''
if command -v node >/dev/null 2>&1 && [[ "$(node --version)" == v24.* ]]; then node_bin=$(command -v node); fi
if [[ -z "$node_bin" ]]; then
  runtime="${'$'}{XDG_DATA_HOME:-$HOME/.local/share}/harbor/runtime/node-v24.21.0-linux-x64"
  if [[ -x "$runtime/bin/node" && "$("$runtime/bin/node" --version)" == v24.21.0 ]]; then node_bin="$runtime/bin/node"; else
    echo 'Preparing the verified Node.js runtime...'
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
 throw Error('unsupported_setup_platform');
}
