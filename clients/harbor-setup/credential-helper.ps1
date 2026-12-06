param([Parameter(Mandatory=$true)][string]$CredentialPath)
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Security
  $sealed = [System.IO.File]::ReadAllBytes($CredentialPath)
  $plain = [System.Security.Cryptography.ProtectedData]::Unprotect($sealed, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
  try { [Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($plain)) }
  finally { [Array]::Clear($plain, 0, $plain.Length) }
} catch {
  [Console]::Error.WriteLine('Harbor credential unavailable; rerun the setup script for this Windows user.')
  exit 1
}
