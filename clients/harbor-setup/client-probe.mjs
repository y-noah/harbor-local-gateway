// Keep npm's Windows command shim as an ordinary supported installation entry.
// Invoked only with --version, before collecting any employee credential.
export const windowsClientProbe = "$ErrorActionPreference='Stop'; $app=Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1; if($app){$cli=Join-Path $app.InstallLocation 'app\\resources\\codex.exe'}else{$found=Get-Command -Name codex.exe,codex.cmd -ErrorAction SilentlyContinue | Select-Object -First 1; if(-not $found){throw 'Codex not found'}; $cli=$found.Source}; & $cli --version; if($LASTEXITCODE -ne 0){exit 1}";

export function setupClientVersion(output){
 const match=output.trim().match(/^codex-cli (\d+)\.(\d+)\.\d+(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?(?=\s|$)/);
 if(!match||Number(match[1])===0&&Number(match[2])<169)throw Error('请先升级 Codex 至支持安全 command auth 的 0.169 系列或更新版本；原配置未修改');
 return match[0].slice('codex-cli '.length);
}
