# Run locally as the Windows account that owns the DPAPI-protected release key.
param([Parameter(Mandatory)][string]$Directory)
$ErrorActionPreference = 'Stop'
$release = (Resolve-Path -LiteralPath $Directory).Path
$config = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'tauri.conf.json') -Raw | ConvertFrom-Json
$key = Join-Path $env:LOCALAPPDATA 'CodeAtlas/ReleaseSigning/desktop.key'
if ((Get-Content -LiteralPath "$key.pub" -Raw).Trim() -cne $config.plugins.updater.pubkey) {
    throw 'Signing key does not match the update channel.'
}
$cli = Join-Path $PSScriptRoot '../node_modules/@tauri-apps/cli/tauri.js'
$files = 'CodeAtlas-macos-arm64.app.tar.gz','CodeAtlas-macos-x64.app.tar.gz','CodeAtlas-windows-x64.exe'
foreach ($file in $files) {
    $path = Join-Path $release $file
    $expected = ((Get-Content -LiteralPath "$path.sha256" -Raw) -split '\s+')[0]
    if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $expected) { throw "Checksum mismatch for $file" }
}
foreach ($file in $files) {
    $path = Join-Path $release $file
    $start = [Diagnostics.ProcessStartInfo]::new('node')
    $start.UseShellExecute = $false
    foreach ($argument in @($cli,'signer','sign','--app-version',$config.version,'-p','',$path)) {
        $start.ArgumentList.Add($argument)
    }
    $bytes = [System.Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes("$key.dpapi"),$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    try {
        $start.Environment['TAURI_SIGNING_PRIVATE_KEY'] = [Text.Encoding]::UTF8.GetString($bytes).Trim()
        $process = [Diagnostics.Process]::Start($start)
    } finally {
        [Array]::Clear($bytes,0,$bytes.Length)
        $null = $start.Environment.Remove('TAURI_SIGNING_PRIVATE_KEY')
    }
    $process.WaitForExit()
    if ($process.ExitCode -ne 0 -or !(Test-Path -LiteralPath "$path.sig")) { throw "Signing failed for $file" }
}
