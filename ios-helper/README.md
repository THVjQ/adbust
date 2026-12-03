# SOS iOS Helper

Lets the adbust web page run the **iPhone security check** and the
**phone data transfer** (`/data`). A web page can't
talk to an iPhone (there is no WebUSB route to iOS), so this small program
runs on the shop PC, listens on **127.0.0.1:47320 only**, and does the
iPhone work for the page. Everything stays on that PC.

It drives [pymobiledevice3](https://github.com/doronz88/pymobiledevice3)
(Apple's device protocols, cross-platform) and
[MVT](https://docs.mvt.re) (Amnesty's Mobile Verification Toolkit) through
their command lines. They're pinned in `requirements.txt`: bump them
deliberately and re-test, because a new major version can rename a command.

## What it checks

**Quick scan** (seconds):
- every installed app and how it was signed: App Store, TestFlight,
  enterprise certificate (MEDIUM), developer certificate / sideloaded (HIGH)
- jailbreak tools (Cydia, Sileo, TrollStore, Dopamine, palera1n…) — HIGH
- configuration profiles: any MDM / VPN / proxy / certificate-looking
  profile is HIGH, anything else MEDIUM
- supervision / MDM enrolment (a personal phone should never be) — HIGH
- bundle ids against the stalkerware/spyware lists the page sends it

**Deep scan** (10–30 min): an encrypted local backup, decrypted and checked
by MVT against its latest indicators (Pegasus, Predator, the Echap
stalkerware set and the rest). If backup encryption is off, the helper turns
it on with a random password, and turns it back off afterwards (the iPhone
asks for its passcode both times). If the customer already has a backup
password, the page asks for it. **The backup is deleted as soon as the scan
ends**, success or not, and leftovers from a crash are deleted on start-up.
It needs free disk space roughly the size of the phone's used storage
(refuses under 10 GB).

Fixing things on an iPhone is done on the phone; the page says where for
each finding.

## Data transfer (1.1.0+)

- **Copy off an iPhone** (`POST /data/export`): photos and videos straight
  off the phone (AFC, dates kept; HEIC turned into JPEG on request with
  `?jpg=1`), and contacts, messages (with their photos), call history,
  calendar and the app list read out of an encrypted backup. Same password
  handling as the deep scan. The backup is deleted as soon as it has been
  read; the exported files are deleted when the page says it's finished, after
  3 hours otherwise, and on start-up.
- **Whole-iPhone copy** (`POST /data/clone`): encrypted backup of the old
  iPhone restored onto the new one (replacing its contents). Refuses if the
  new iPhone has an older iOS; Find My must be off on it. Encryption the
  helper switched on is switched off again on both phones.

## API

| | |
|---|---|
| `GET /health` | `{helper, version}` |
| `GET /ios/status` | version, connected iPhone, and its state: `none`, `trust`, `locked`, `denied`, `tool` (no Apple drivers), `ready` |
| `POST /ios/hello` | `{token}` for the calls below (`X-Helper-Token`) |
| `POST /ios/pair` | shows "Trust This Computer?" on the iPhone; the page retries until it's tapped |
| `POST /ios/scan/quick` | apps, profiles, supervision, jailbreak → findings |
| `POST /ios/scan/deep` | `{udid?, password?}` → `{job}` |
| `GET /ios/job/<id>` | `state` (running/done/error/cancelled/needs_password), `stage`, `progress`, `ask` (what to do on the phone), `result` |
| `POST /ios/job/<id>/cancel` | |
| `GET /ios/devices` | every iPhone on USB, each with its own state |
| `POST /data/export` | `{udid, what:[photos, contacts, messages, calls, calendar, apps], password?}` → `{job}`; the job's `result` lists everything, each file with an index |
| `GET /data/job/<id>/file/<i>[?jpg=1]` | one exported file |
| `GET /data/job/<id>/file/<i>?thumb=1` | small JPEG preview of an exported photo for the picker (1.2.0+; 204 for videos) |
| `GET /ios/firmware?udid=` | the signed IPSW this iPhone would get (1.3.0+) |
| `POST /ios/restore` | flash it: `{udid, mode: update\|erase}` → `{job}` (1.3.0+) |
| `POST /data/job/<id>/done` | delete the export now |
| `POST /data/clone` | `{from, to, password?}` → `{job}` |

Who can call it: requests must come to `127.0.0.1`/`localhost` on our port
(Host header, stops DNS rebinding), from an allowed **Origin**
(`https://adb.thvjq.com.au`, plus `http://localhost:8017` for development;
add more with `SOS_HELPER_ORIGINS=a,b` or `"origins"` in `config.json`), and
everything but status/hello/health needs the token. Preflights answer
`Access-Control-Allow-Private-Network: true` for Chrome's local-network rules.
**Chrome will ask the tech once to allow the site to reach local devices —
click Allow.**

Settings and the token live in `%LOCALAPPDATA%\SOS iOS Helper` (Windows),
`~/Library/Application Support/SOS iOS Helper` (Mac) or
`~/.local/share/sos-ios-helper` (Linux).

## Install

**Windows:** `SOS-iOS-Helper-Setup.exe` — per-user, no admin. Starts at
login, and offers the **Apple Devices** app from the Microsoft Store if
Apple's drivers aren't installed (they're what lets any program see an
iPhone). The page's download button points at
`https://github.com/THVjQ/adbust/releases/latest/download/SOS-iOS-Helper-Setup.exe`.

<a id="macos"></a>**macOS:** `sh ios-helper/packaging/macos/install.sh` (needs
python3). Installs into Application Support and starts at login with a
LaunchAgent. macOS has Apple's device support built in.

**From source (any OS):**
```
python -m venv .venv && .venv/bin/pip install -r ios-helper/requirements.txt
.venv/bin/python ios-helper/sos_ios_helper.py
```
Linux also needs `usbmuxd` running.

## Building the Windows installer

CI does it: `.github/workflows/ios-helper.yml` runs the tests, builds with
PyInstaller + Inno Setup on `windows-latest`, smoke-tests the frozen exe
(both bundled tools run, `/health` answers, a foreign Origin is refused) and
uploads the installer as an artifact. **Pushing a tag `ios-helper-v1.0.0`
publishes it as a GitHub release**, which is what the page links to. By hand
on Windows: `ios-helper\packaging\windows\build.ps1`.

Signing: add `WINDOWS_CERT_PFX` (base64 .pfx) and `WINDOWS_CERT_PASSWORD`
repo secrets and CI signs it. Unsigned, Windows SmartScreen shows "unknown
publisher" on first run (More info → Run anyway).

Version: `soshelper/__init__.py`. The page refuses helpers older than
`MIN_HELPER_VERSION` in `web/client/src/threat/ios.js` and shows "Update
helper".

## Tests

```
python -m unittest discover -s ios-helper/tests -v
```
No iPhone needed: the tools are faked at the command-line boundary, so the
whole HTTP layer, pairing retries, quick scan and the deep-scan job
(encryption on/off, password via environment not argv, backup deleted) run
for real.
