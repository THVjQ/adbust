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
**Unlisted:** it only exists at `/Protection` (e.g. https://adb.thvjq.com.au/Protection).
The normal page has no link to it and removes its entry points, and never contacts the
iOS helper on localhost.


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
