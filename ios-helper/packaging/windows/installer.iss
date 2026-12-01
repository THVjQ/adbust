; SOS iOS Helper — Windows installer (Inno Setup 6).
; Per-user install, no admin rights needed: it only runs a small program at
; login that listens on 127.0.0.1:47320 for the adbust web page.

#define AppName "SOS iOS Helper"
#define AppVersion GetEnv("HELPER_VERSION")
#if AppVersion == ""
  #define AppVersion "1.0.0"
#endif

[Setup]
AppId={{6E3E1B4C-5D0F-4B7A-9C21-2F7B1D0A9E31}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher=SOS
AppPublisherURL=https://adb.thvjq.com.au
DefaultDirName={localappdata}\Programs\{#AppName}
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir=..\..\dist
OutputBaseFilename=SOS-iOS-Helper-Setup
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=force
UninstallDisplayName={#AppName}

[Files]
Source: "..\..\build\pyi\{#AppName}\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion

[Icons]
; Starts with Windows (current user), and a Start-menu entry to start it by hand.
Name: "{userstartup}\{#AppName}"; Filename: "{app}\{#AppName}.exe"
Name: "{group}\{#AppName}"; Filename: "{app}\{#AppName}.exe"
Name: "{group}\Uninstall {#AppName}"; Filename: "{uninstallexe}"

[Run]
Filename: "{app}\{#AppName}.exe"; Description: "Start the helper now"; Flags: nowait postinstall
Filename: "ms-windows-store://pdp/?ProductId=9NP83LWLPZ9K"; Description: "Get Apple Devices (needed to see iPhones)"; Flags: shellexec postinstall unchecked skipifsilent; Check: NeedAppleDrivers

[UninstallRun]
Filename: "{cmd}"; Parameters: "/C taskkill /F /IM ""{#AppName}.exe"""; Flags: runhidden; RunOnceId: "StopHelper"

[UninstallDelete]
; Settings + any interrupted scan folder. Scans delete their own backups.
Type: filesandordirs; Name: "{localappdata}\{#AppName}"

[Code]
// The helper reaches iPhones through Apple Mobile Device Service, which comes
// with iTunes or the Apple Devices app. Offer the Store page if it's missing.
function NeedAppleDrivers: Boolean;
begin
  Result := not (RegKeyExists(HKLM, 'SYSTEM\CurrentControlSet\Services\Apple Mobile Device Service')
              or RegKeyExists(HKLM, 'SYSTEM\CurrentControlSet\Services\AppleMobileDeviceService'));
end;

procedure InitializeWizard;
begin
  if NeedAppleDrivers then
    MsgBox('Apple''s iPhone drivers aren''t installed on this PC.' + #13#10 + #13#10 +
           'The helper needs them to see an iPhone. Install the free "Apple Devices" ' +
           'app from the Microsoft Store (or iTunes) — the last page of this ' +
           'installer can open it for you.', mbInformation, MB_OK);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Code: Integer;
begin
  // Replace a running copy on upgrade.
  if CurStep = ssInstall then
    Exec(ExpandConstant('{cmd}'), '/C taskkill /F /IM "{#AppName}.exe"', '', SW_HIDE,
         ewWaitUntilTerminated, Code);
end;
