# Builds the SOS iOS Helper installer on Windows:
#   powershell -ExecutionPolicy Bypass -File ios-helper\packaging\windows\build.ps1
# Output: ios-helper\dist\SOS-iOS-Helper-Setup.exe
# Needs Python 3.12 and Inno Setup 6 (winget install JRSoftware.InnoSetup).
# CI does the same in .github/workflows/ios-helper.yml.
$ErrorActionPreference = "Stop"
$root = Resolve-Path "$PSScriptRoot\..\.."
Set-Location $root

python -m venv .venv-build
.\.venv-build\Scripts\python -m pip install --upgrade pip
.\.venv-build\Scripts\pip install -r requirements.txt pyinstaller==6.16.0

# One folder, no console window. --collect-all pulls in each package's data
# files and lazily imported submodules (pymobiledevice3 and mvt have many).
.\.venv-build\Scripts\pyinstaller --noconfirm --clean --onedir --windowed `
  --name "SOS iOS Helper" `
  --collect-all pymobiledevice3 --collect-all mvt --collect-all pyiosbackup --collect-all pillow_heif `
  --collect-all iphone_backup_decrypt --collect-all tld --collect-all pytun_pmd3 --collect-data certifi `
  --collect-submodules soshelper `
  --distpath build\pyi --workpath build\pyi-work `
  sos_ios_helper.py
if ($LASTEXITCODE) { throw "pyinstaller failed" }

# Smoke test the frozen build before packaging it.
$exe = "build\pyi\SOS iOS Helper\SOS iOS Helper.exe"
$v = & $exe --version | Out-String
if ($v.Trim() -ne (Select-String -Path soshelper\__init__.py -Pattern 'VERSION = "(.+)"').Matches[0].Groups[1].Value) {
  throw "frozen helper reports version '$v'"
}

$iscc = "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe"
if (-not (Test-Path $iscc)) { $iscc = "iscc" }
& $iscc packaging\windows\installer.iss
if ($LASTEXITCODE) { throw "Inno Setup failed" }
Write-Host "built dist\SOS-iOS-Helper-Setup.exe"
