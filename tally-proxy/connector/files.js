/**
 * Small files the installer writes next to the exe.
 */

/** Starts the connector hidden unless it is already answering (Windows startup + Tally TDL). */
export const START_HIDDEN_VBS = `' JBT Tally Connector - start hidden (used at Windows start-up and by the Tally TDL)
Option Explicit
Dim sh, fso, dir
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
If Not IsRunning() Then
    sh.Run """" & dir & "\\JBTTallyConnector.exe"" --background", 0, False
End If

Function IsRunning()
    IsRunning = False
    On Error Resume Next
    Dim http
    Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
    If Err.Number <> 0 Then Exit Function
    http.setTimeouts 1000, 1000, 1500, 1500
    http.Open "GET", "http://127.0.0.1:3001/health", False
    http.Send
    If Err.Number = 0 Then
        If http.Status = 200 Then IsRunning = True
    End If
    On Error GoTo 0
End Function
`;

/** Start menu / Desktop shortcut: make sure it runs, then open the status page. */
export const OPEN_STATUS_VBS = `' JBT Tally Connector - open the status page
Dim sh, fso
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
sh.Run """" & fso.GetParentFolderName(WScript.ScriptFullName) & "\\JBTTallyConnector.exe"" --open", 0, False
`;

/** Used by the TDL's F6 "Stop Proxy" button. */
export const STOP_BAT = `@echo off\r\n"%~dp0JBTTallyConnector.exe" --stop\r\n`;

/**
 * The TDL from tally-tdl/, pointed at the install folder: it starts the connector
 * through start-hidden.vbs instead of the old dev scripts.
 */
export function buildInstalledTdl(source, installDir) {
    const tdlPath = installDir.replace(/\\/g, '\\\\'); // TDL strings escape backslashes
    let out = source;
    const replaceAll = (from, to, label) => {
        if (!out.includes(from)) throw new Error(`TDL template changed: "${label}" not found`);
        out = out.split(from).join(to);
    };
    replaceAll('C:\\\\Users\\\\dell\\\\Documents\\\\GitHub\\\\TALLY_REPORTING\\\\tally-tdl', tdlPath, 'TDL folder default');
    replaceAll('C:\\\\Users\\\\dell\\\\Documents\\\\GitHub\\\\TALLY_REPORTING\\\\tally-proxy', tdlPath, 'proxy folder default');
    replaceAll('JBTLauncherScript    : ##JBTTDLFolderPath + "\\\\start-proxy-silent.vbs"',
        `JBTLauncherScript    : "${tdlPath}\\\\start-hidden.vbs"`, 'launcher script');
    replaceAll('JBTStopScript        : ##JBTTDLFolderPath + "\\\\stop-proxy.bat"',
        `JBTStopScript        : "${tdlPath}\\\\stop-proxy.bat"`, 'stop script');
    return out;
}
