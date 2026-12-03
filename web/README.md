# adbust web

The website version: plug a phone into a **Windows, Mac or Linux** computer, open
the site in **Chrome or Edge**, and clean it. Safari
and Firefox have no WebUSB, so on a Mac it has to be Chrome or Edge.

1. **Connect phone.** You only press it the first time. After that, plugging the phone in is enough.
2. Every app is read with its real name and split into **user apps** and
   **system apps**.
3. Any user app that someone else already removed is listed in a prompt with
   *Remove ticked* / *Keep all*.
4. **Apps that opened** fills in live. Ads (AD) and apps drawing over the
   screen are ticked automatically. *Uninstall selected* removes everything
   ticked in one go. System apps can't be ticked.
5. Every app removed with the uninstall button — ticked by hand, caught
   popping up, or from the prompt — goes into the shared database for the
   next person. Ones that aren't adware are marked good in the hidden
   sorter (Ctrl+Shift+E), which takes them off the list.

## Pages

| address | page | script |
|---|---|---|
| `/` | home: a button for each tool, plus the SOS iOS Helper download | none |
| `/adware` | remove pop-up/adware apps (Android) | `client/src/main.js` → `static/app.js` |
| `/security` | Security check, Android or iPhone (Testing) | `client/src/security.js` + `threat/` → `static/security.js` |
| `/data` | phone data transfer (Testing) | `client/src/data/` → `static/data.js` |
| `/restore` | reset/reinstall a locked iPhone (Testing) | `client/src/restore.js` → `static/restore.js` |

`/Protection` (old address) redirects to `/security`.

## How it works

```
browser ──WebUSB──▶ phone          (adb protocol, in the page: Tango / ya-webadb)
browser ──HTTPS───▶ server.py      (the page, and the shared bad-app list)
```

The server never touches a phone. It serves `static/` and these endpoints
(plus `/api/threat/*`, see the security check below):

| endpoint | |
|---|---|
| `GET /api/badapps` (or `/badapps.json`) | The shared list, in the same format as the repo's `badapps.json`, so the desktop app can sync from it: `ADBUST_DB_URL=https://abd.nexlink.com.au/badapps.json` |
| `POST /api/removed` | `{"client": "<random id>", "apps": [{"pkg", "label", "how"}]}` |

Guard rails on the shared list:
- Each browser counts **once per app**, so `reports` is the number of
  different people who removed it.
- Core system packages (`android`, `com.android.*`, `com.samsung.android.*`,
  …) are always refused.
- Each browser can report 200 apps a day, and each IP 600.
- Every removal is reported, with `how` = `popup`, `manual` or `database`.
  Apps marked good in the sorter (`POST /api/good`) are left out of
  `/api/badapps` whatever their reports say.

App names come from `helper/`, a ~4 KB dex run with `app_process`. It is
copied to `/data/local/tmp`, run once, and deleted. Nothing is installed on
the phone. Plain adb can't read app labels.

WebUSB only works on HTTPS (or `localhost`), so a LAN `http://` address
won't connect to phones. The site has to be reached through its HTTPS name.

## Security check (stalkerware & spyware)
**In testing**, labelled "Testing", on its own page at `/security` since
2026-12-03 (it was on the ad-cleaner page before that; `/Protection` redirects
here). It makes its own adb connection, so it no longer shares one with the
ad cleaner.


The **Run security check** card (after connecting a phone) scans for known
stalkerware, mercenary spyware and dodgy monitoring apps. It's a
known-threat scanner, not a guarantee, and every result says so.

**Android**, over the same WebUSB connection:
1. The dex helper's `--threat` mode lists every package with its signing
   certificate SHA-1/SHA-256, granted permissions and privileged services
   (read in pages of 60). If it can't run, `pm list packages -f -i -U` +
   `dumpsys package` are used instead (no certificates then — the report
   says so). Plus accessibility services, notification listeners, device
   admins / owners, Play Protect, apps allowed to install apps, proxy,
   always-on VPN, root and security patch.
2. Matches package names, certificates and APK SHA-256s (computed **on the
   phone** with `sha256sum`; nothing is pulled off it) against the
   indicators: mercenary spyware → **CRITICAL**, Echap stalkerware →
   **HIGH**, Echap "watchware" (Life360, FamiSafe…) → **MEDIUM**.
3. Heuristics: sideloaded + accessibility or device admin → HIGH; no icon +
   SMS/location/mic/notification access → MEDIUM; generic system-style name
   not signed with the phone's own certificates → MEDIUM; Play Protect off,
   install-unknown-apps → INFO; anything else with accessibility /
   notification / admin access → INFO so it gets asked about.
4. Optional VirusTotal: sideloaded and flagged APK hashes are looked up
   through `server.py` (the key never reaches a browser; only the hash is
   sent; paced at 4/min for the free tier, cached a week). Put a free key in
   `<data>/vt-api-key` (or `VT_API_KEY`). No key → the step is skipped.

**Clean selected** pre-ticks HIGH, leaves MEDIUM unticked, and always shows
the safety prompt first (Proceed / Skip / Save report first). Per app:
device admin off (`dpm remove-active-admin`; if Android refuses, App info
opens on the phone and the row gets a Retry), accessibility and
notification access removed, force-stop, uninstall (disable if refused),
re-checked, then a full re-scan. **CRITICAL disables cleaning entirely** and
shows the Amnesty Security Lab / Access Now referral. Security-check removals
are *not* reported to the shared adware database.

**iPhone** needs the local [SOS iOS Helper](../ios-helper/README.md). The
page only pings `127.0.0.1:47320` on PCs that have used it before or when an
Apple device shows up on USB, so ordinary visitors never get Chrome's
local-network prompt.

The **report** (download as HTML, or print → Save as PDF) is built in the
browser: device, what was checked, findings, actions taken, the
customer checklist (Google/Apple account, location sharing, Safety Check…),
limits, and 1800RESPECT. Nothing about the phone is stored on the server.

### Indicators

`threatintel.py` compiles MVT's own source index
(`mvt-project/mvt-indicators/indicators.yaml`, which includes Echap's
`stalkerware.stix2`) into `/api/threat/iocs`: only what can be matched on an
installed app (package, certificate, APK hash, profile id). The server
refreshes it in the background once a day into `<data>/threat-iocs.json`,
keeps the old copy if a fetch fails, and falls back to the bundled
`threat-iocs.snapshot.json`. Refresh the snapshot with
`python3 web/threatintel.py build web/threat-iocs.snapshot.json`.

### Tests

```
cd web/client && npm test                                     # engine + Android flow, fake phone
python -m unittest tests.test_threatscan_server tests.test_web_server
python -m unittest discover -s ios-helper/tests
```

## Data transfer (`/data`, in testing)

**https://adb.thvjq.com.au/data** copies a customer's data from an old phone
to a new one, or to a USB drive. Linked from the home page (it was unlisted at
first). Progress shows a speed graph and time left (`data/speed.js`). Code: `client/src/data/`, page `static/data.html`.

| from \ to | Android (USB) | iPhone (QR + Wi-Fi) | USB drive / folder |
|---|---|---|---|
| **Android** (WebUSB) | photos, music, files, contacts (added directly), texts + calls (via SMS Backup & Restore), calendar (.ics), apps (APKs) | photos/videos into Photos, contacts, calendar; music/files into Files; texts as a readable copy | everything, readable |
| **iPhone** (helper) | photos (HEIC kept on Android 10+), contacts, iMessages/texts + calls (SMS Backup & Restore), calendar, app list | **whole-iPhone copy** (backup → restore) or photos/contacts/calendar | photos as JPG, contacts .vcf/.csv, messages as web pages with their photos, calls, calendar, app list |

Step 3 reads the old phone first (Android: straight away, with a live list of
what it's finding; iPhone: after "Read the iPhone", which runs the helper's
export), then every category can be opened in a **picker**: photos and videos
as a preview grid by month with folder chips (Camera, Screenshots, WhatsApp
Images…), and contacts, chats, calls, events, songs, files and apps as lists,
all with tick boxes and search (`data/inventory.js`, `data/picker.js`).
Previews come from `Thumbs` in the on-phone dex (Android) or `?thumb=1` on the
helper (iPhone, helper 1.2.0+; older helpers just show file names).

**WhatsApp** (Android source): WhatsApp keeps its nightly chat backup and all
its media in shared storage (`Android/media/com.whatsapp/WhatsApp`, or
`/sdcard/WhatsApp` on older phones), the one bit of app data USB debugging can
read. To another Android phone the page installs WhatsApp (the old phone's APK,
else opens its Play Store page), puts aside any different chat backup already
there (`Databases-before-<time>`), copies the files, grants media/contacts
permissions and opens WhatsApp: the tech verifies the number and taps Restore.
The card warns when the backup is over a day old. To a folder: `WhatsApp/`.

**Samsung → Samsung**: app logins and data inside apps can only be moved by
Smart Switch (privileged system app). The page shows a card with the steps and
a button that opens Smart Switch on both phones (`com.sec.android.easyMover`).

How each part works:
- **Android** is read and written over WebUSB with the phone's own tools:
  `find`/`stat` + adb sync for files (dates kept, hidden and `Android/` app
  folders skipped, files already on the target skipped so a re-run is safe),
  `content` for contacts (as vCards), SMS, call log and calendar. Contacts are
  added on the new phone by `DataTool` in the helper dex (`helper/src/DataTool.java`),
  falling back to a .vcf in Download. Android only lets the default SMS app
  write texts, so they go in as an **SMS Backup & Restore** XML (plus a
  readable copy in Documents). Contacts/calendars that live in a Google
  account aren't copied Android → Android: they come back by signing in.
- **iPhone as the source** goes through the SOS iOS Helper ≥ 1.1.0
  (`ios-helper/`): photos straight off the phone (AFC), and contacts,
  messages, calls and calendar from an encrypted backup it makes and deletes.
- **iPhone as the target** needs no helper and no cable: the PC shows a QR
  code; the iPhone opens `/data?r=<room>#<key>` in Safari and pulls items in
  batches, saving them with the share sheet ("Save N Images"), or iOS's own
  "Add All Contacts"/"Add All" screens. The PC and iPhone connect directly
  with WebRTC over the shop Wi-Fi; if that fails (guest Wi-Fi isolation) the
  data goes through the server's relay instead. Either way it's AES-GCM
  encrypted in the browser with a key that is only in the QR's `#fragment`,
  which browsers never send to a server. The relay (`/api/xfer`, `Relay` in
  `server.py`) only keeps opaque blobs in memory, ≤ 8 MB per box and 192 MB
  overall, and forgets a room after 30 idle minutes.
- **USB drive / folder** uses Chrome's folder picker (File System Access API)
  and writes normal files plus a `READ ME.html`.
- **iPhone → iPhone** offers the whole-phone copy (helper backup of the old
  one, restored onto the new one, like Finder does). The new iPhone's
  contents are replaced; Find My must be off on it.

WhatsApp, authenticator apps, banking apps and eSIMs can't be moved by any
tool like this; the page ends with a checklist for those.

Tests: `npm test` in `client/` (formats, parsing, what-goes-where),
`tests/test_data_server.py` (page + relay), `ios-helper/tests/test_transfer.py`
(backup readers on synthetic iOS databases, export and clone jobs). The
whole flow was run in headless Chromium against simulated phones; **not yet on
real phones.**

## Run locally

```
python3 web/server.py          # http://localhost:8017
```

On Linux, run `adb kill-server` first: only one program can hold the phone's
USB connection.

## Rebuild the browser bundle or helper

Both outputs are committed, so the server needs only Python.

```
cd web/client && npm ci && npm run build   # -> static/app.js
web/helper/build.sh                        # -> static/adbust-applist.dex (needs Android SDK + JDK)
```

## Deploy (Willard)

A TrueNAS custom app, `adbust-web`, built on the host like the other
801X sites. Data lives in `/mnt/Pool1-MAIN/apps/adbust-web/data` (owned by
568, the apps user). Steps are in `deploy-willard.sh`. The public name
`abd.nexlink.com.au` is a Cloudflare Tunnel public hostname pointing at
`http://192.168.0.10:<port>`, and is added in the Cloudflare dashboard.
