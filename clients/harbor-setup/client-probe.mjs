// Keep npm's Windows command shim as an ordinary supported installation entry.
// Invoked only with --version, before collecting any employee credential.
export const windowsClientProbe=String.raw`
$ErrorActionPreference='Stop'
$candidates=@()
try {
 $apps=Get-AppxPackage -Name OpenAI.Codex -ErrorAction Stop | Sort-Object Version -Descending
 foreach($app in $apps) {
  $candidates += Join-Path $app.InstallLocation 'app\resources\codex.exe'
  $candidates += Join-Path $app.InstallLocation 'resources\codex.exe'
 }
} catch {}
$candidates += @(Get-Command -Name codex.exe,codex.cmd -All -ErrorAction SilentlyContinue |
 Where-Object { $_.CommandType -eq 'Application' } | ForEach-Object Source)
foreach($cli in $candidates | Select-Object -Unique){
 if(-not (Test-Path -LiteralPath $cli -PathType Leaf)){continue}
 try {
  $global:LASTEXITCODE=1
  $output=& $cli --version 2>$null
  if($LASTEXITCODE -eq 0 -and ($output -join [Environment]::NewLine).Trim() -match '^codex-cli \d+\.\d+\.\d+'){
   $output
   exit 0
  }
 } catch {}
}
exit 1
`;


export function setupClientVersion(output){
 const match=output.trim().match(/^codex-cli (\d+)\.(\d+)\.\d+(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?(?=\s|$)/);
 if(!match||Number(match[1])===0&&Number(match[2])<169)throw Error('请先升级 Codex 至支持安全 command auth 的 0.169 系列或更新版本；原配置未修改');
 return match[0].slice('codex-cli '.length);
}
