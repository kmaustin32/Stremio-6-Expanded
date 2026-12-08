#define MyAppName "Stremio 6 Expanded"
#define MyAppExe "Stremio 6 Expanded.exe"
#define AssocCapabilities "Software\Stremio6Expanded\Capabilities"
#define AssocClassPrefix "Software\Classes\Stremio6Expanded."
#define public Dependency_NoExampleSetup
#include "CodeDependencies.iss"

[Setup]
AppId={{A73EA706-283D-4D1F-9580-2EFE5349F72D}
AppName={#MyAppName}
AppVersion={#PreviewVersion}
AppPublisher=Stremio 6 Expanded contributors
AppPublisherURL=https://github.com/kmaustin32/Stremio-6-Expanded
AppUpdatesURL=https://github.com/kmaustin32/Stremio-6-Expanded/releases
DefaultDirName={localappdata}\Programs\{#MyAppName}
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
DisableProgramGroupPage=yes
ChangesAssociations=yes
WizardStyle=modern
OutputBaseFilename=Stremio-6-Expanded-{#PreviewVersion}-x64-Setup
Compression=lzma2
SolidCompression=yes
SetupIconFile=..\images\stremio.ico
UninstallDisplayIcon={app}\{#MyAppExe}

[Files]
Source: "{#PayloadDir}\*"; DestDir: "{app}"; Flags: ignoreversion
; Keep existing taskbar pins functional; new installations only get the new executable.
Source: "{#PayloadDir}\{#MyAppExe}"; DestDir: "{app}"; DestName: "Stremio6-Custom.exe"; Flags: ignoreversion; Check: HasLegacyExecutable

[InstallDelete]
Type: files; Name: "{userprograms}\Stremio6-Custom.lnk"

[Icons]
Name: "{userprograms}\{#MyAppName}"; Filename: "{app}\{#MyAppExe}"

[Registry]
; Advertise Expanded as a choice using its own ProgIDs. Windows manages defaults.
Root: HKCU; Subkey: "Software\RegisteredApplications"; ValueType: string; ValueName: "{#MyAppName}"; ValueData: "{#AssocCapabilities}"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "{#AssocCapabilities}"; ValueType: string; ValueName: "ApplicationName"; ValueData: "{#MyAppName}"; Flags: uninsdeletekey
Root: HKCU; Subkey: "{#AssocCapabilities}"; ValueType: string; ValueName: "ApplicationDescription"; ValueData: "Opens Stremio links, magnet links, and BitTorrent files"
Root: HKCU; Subkey: "{#AssocCapabilities}"; ValueType: string; ValueName: "ApplicationIcon"; ValueData: "{app}\{#MyAppExe},0"
Root: HKCU; Subkey: "{#AssocCapabilities}\URLAssociations"; ValueType: string; ValueName: "stremio"; ValueData: "Stremio6Expanded.Url"
Root: HKCU; Subkey: "{#AssocCapabilities}\URLAssociations"; ValueType: string; ValueName: "magnet"; ValueData: "Stremio6Expanded.Magnet"
Root: HKCU; Subkey: "{#AssocCapabilities}\FileAssociations"; ValueType: string; ValueName: ".torrent"; ValueData: "Stremio6Expanded.Torrent"

Root: HKCU; Subkey: "{#AssocClassPrefix}Url"; ValueType: string; ValueData: "URL:Stremio link"; Flags: uninsdeletekey
Root: HKCU; Subkey: "{#AssocClassPrefix}Url"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "{#AssocClassPrefix}Url\DefaultIcon"; ValueType: string; ValueData: "{app}\{#MyAppExe},0"
Root: HKCU; Subkey: "{#AssocClassPrefix}Url\shell\open\command"; ValueType: string; ValueData: """{app}\{#MyAppExe}"" ""%1"""

Root: HKCU; Subkey: "{#AssocClassPrefix}Magnet"; ValueType: string; ValueData: "URL:BitTorrent magnet"; Flags: uninsdeletekey
Root: HKCU; Subkey: "{#AssocClassPrefix}Magnet"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "{#AssocClassPrefix}Magnet\DefaultIcon"; ValueType: string; ValueData: "{app}\{#MyAppExe},0"
Root: HKCU; Subkey: "{#AssocClassPrefix}Magnet\shell\open\command"; ValueType: string; ValueData: """{app}\{#MyAppExe}"" ""%1"""

Root: HKCU; Subkey: "{#AssocClassPrefix}Torrent"; ValueType: string; ValueData: "BitTorrent file"; Flags: uninsdeletekey
Root: HKCU; Subkey: "{#AssocClassPrefix}Torrent\DefaultIcon"; ValueType: string; ValueData: "{app}\{#MyAppExe},0"
Root: HKCU; Subkey: "{#AssocClassPrefix}Torrent\shell\open\command"; ValueType: string; ValueData: """{app}\{#MyAppExe}"" ""%1"""
Root: HKCU; Subkey: "Software\Classes\.torrent\OpenWithProgids"; ValueType: string; ValueName: "Stremio6Expanded.Torrent"; ValueData: ""; Flags: uninsdeletevalue uninsdeletekeyifempty

[Run]
Filename: "{app}\{#MyAppExe}"; Description: "Open Stremio 6 Expanded"; Flags: postinstall nowait skipifsilent

[Code]
function HasLegacyExecutable: Boolean;
begin
  Result := FileExists(ExpandConstant('{app}\Stremio6-Custom.exe'));
end;

function InitializeSetup: Boolean;
begin
  Dependency_AddWebView2;
  Result := True;
end;
