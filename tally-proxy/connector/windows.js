/**
 * Small Windows helpers for the connector installer (no admin rights needed except
 * where noted). PowerShell scripts get their values through environment variables so
 * paths with spaces or quotes never need escaping.
 */
import { execFileSync, spawn } from 'child_process';

/** Run a PowerShell script; values are passed as $env:NAME. */
export function runPowerShell(script, env = {}, { timeout = 60000 } = {}) {
    const encoded = Buffer.from(`$ErrorActionPreference = 'Stop'\n${script}`, 'utf16le').toString('base64');
    return execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
        encoding: 'utf8',
        windowsHide: true,
        timeout,
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
}

const RUN_KEY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const UNINSTALL_KEY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\JBTTallyConnector';
const SHORTCUT_NAME = 'JBT Tally Connector.lnk';

/** Start with Windows, "Apps & features" entry, Start menu + Desktop shortcuts. */
export function registerApp({ exe, dir, version, sizeKb }) {
    runPowerShell(`
$exe = $env:JBT_EXE; $dir = $env:JBT_DIR
New-ItemProperty -Path '${RUN_KEY}' -Name 'JBTTallyConnector' -PropertyType String -Force -Value ('wscript.exe "' + $dir + '\\start-hidden.vbs"') | Out-Null

$u = '${UNINSTALL_KEY}'
New-Item -Path $u -Force | Out-Null
$vals = @{
  DisplayName = 'JBT Tally Connector'
  DisplayVersion = $env:JBT_VER
  Publisher = 'Jay Baudhimai Traders'
  DisplayIcon = $exe + ',0'
  InstallLocation = $dir
  UninstallString = '"' + $exe + '" --uninstall'
  QuietUninstallString = '"' + $exe + '" --uninstall --quiet'
}
foreach ($k in $vals.Keys) { New-ItemProperty -Path $u -Name $k -Value $vals[$k] -PropertyType String -Force | Out-Null }
foreach ($k in 'NoModify','NoRepair') { New-ItemProperty -Path $u -Name $k -Value 1 -PropertyType DWord -Force | Out-Null }
New-ItemProperty -Path $u -Name 'EstimatedSize' -Value ([int]$env:JBT_SIZE) -PropertyType DWord -Force | Out-Null

$sh = New-Object -ComObject WScript.Shell
foreach ($folder in @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop'))) {
  if (-not $folder) { continue }
  $l = $sh.CreateShortcut((Join-Path $folder '${SHORTCUT_NAME}'))
  $l.TargetPath = 'wscript.exe'
  $l.Arguments = '"' + $dir + '\\open-status.vbs"'
  $l.WorkingDirectory = $dir
  $l.IconLocation = $exe + ',0'
  $l.Description = 'TallyPrime ko web app se jodne wala connector'
  $l.Save()
}
`, { JBT_EXE: exe, JBT_DIR: dir, JBT_VER: version, JBT_SIZE: String(Math.round(sizeKb || 0)) });
}

export function unregisterApp() {
    runPowerShell(`
Remove-ItemProperty -Path '${RUN_KEY}' -Name 'JBTTallyConnector' -ErrorAction SilentlyContinue
Remove-Item -Path '${UNINSTALL_KEY}' -Recurse -Force -ErrorAction SilentlyContinue
foreach ($folder in @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop'))) {
  if ($folder) { Remove-Item -LiteralPath (Join-Path $folder '${SHORTCUT_NAME}') -Force -ErrorAction SilentlyContinue }
}
`);
}

/**
 * Stop running connector copies (not this process) and the cloudflared they started.
 * Also stops an old `node server.js` proxy holding the port (pre-exe setup).
 */
export function stopConnectors({ port = 3001 } = {}) {
    try {
        runPowerShell(`
$ErrorActionPreference = 'SilentlyContinue'
$me = [int]$env:JBT_PID
Get-Process JBTTallyConnector | Where-Object { $_.Id -ne $me } | Stop-Process -Force
$owners = Get-NetTCPConnection -LocalPort ([int]$env:JBT_PORT) -State Listen | Select-Object -ExpandProperty OwningProcess -Unique
foreach ($p in $owners) {
  $proc = Get-Process -Id $p
  if ($proc -and $proc.Id -ne $me -and $proc.ProcessName -in @('node','JBTTallyConnector')) { Stop-Process -Id $proc.Id -Force }
}
Get-Process cloudflared | Where-Object { $_.Path -like '*JBTTallyConnector*' -or $_.Path -like '*tally-proxy*' } | Stop-Process -Force
Start-Sleep -Milliseconds 500
`, { JBT_PID: String(process.pid), JBT_PORT: String(port) });
    } catch { /* nothing running */ }
}

/** Run this exe elevated (UAC prompt) with the given args and wait. Returns false if declined. */
export function runElevated(exe, args) {
    try {
        runPowerShell(`
$argList = ($env:JBT_ARGS | ConvertFrom-Json) | ForEach-Object { '"' + $_ + '"' }
$p = Start-Process -FilePath $env:JBT_EXE -ArgumentList $argList -Verb RunAs -Wait -PassThru -WindowStyle Hidden
exit $p.ExitCode
`, { JBT_EXE: exe, JBT_ARGS: JSON.stringify(args) }, { timeout: 180000 });
        return true;
    } catch {
        return false;
    }
}

/** Start a program fully detached and hidden (keeps running after we exit). */
export function startDetached(exe, args = []) {
    const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
}

export function openUrl(url) {
    startDetached('rundll32.exe', ['url.dll,FileProtocolHandler', url]);
}

/** Delete the install folder a few seconds after we exit (an exe can't delete itself). */
export function deleteFolderLater(dir) {
    const child = spawn('cmd.exe', ['/d', '/c', `ping 127.0.0.1 -n 4 >nul & rmdir /s /q "${dir}"`], {
        detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.unref();
}
