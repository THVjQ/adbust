// Device-testing Phase 2: the Android read-only sweep. Pure parsers that turn
// `dumpsys` output into a test result {result, how, note}. All read-only — they
// never change anything on the phone. The page runs the matching adb command
// and passes its text here.

const R = (result, note, how = "auto") => ({ result, note, how });
const num = (s) => { const n = parseFloat(s); return Number.isFinite(n) ? n : null; };
const grab = (text, re) => (re.exec(text) || [])[1];

/** `dumpsys battery` → health + a charging snapshot. */
export function battery(text) {
  const health = grab(text, /health:\s*(\d+)/);
  const level = num(grab(text, /level:\s*(\d+)/));
  const HEALTH = { 1: "unknown", 2: "good", 3: "overheat", 4: "dead",
                   5: "over-voltage", 6: "failure", 7: "cold" };
  const name = HEALTH[health] || "unknown";
  const note = `Health: ${name}${level != null ? `, charge ${level}%` : ""}.`;
  if (name === "good") return R("pass", note);
  if (["dead", "failure", "over-voltage", "overheat"].includes(name)) return R("fail", note);
  return R("skip", note + " Check manually.");
}

/** Charging right now, from `dumpsys battery`. */
export function charging(text) {
  const status = num(grab(text, /status:\s*(\d+)/));          // 2 = charging, 5 = full
  const ac = /AC powered:\s*true/.test(text);
  const usb = /USB powered:\s*true/.test(text);
  const wireless = /Wireless powered:\s*true/.test(text);
  const dock = /Dock powered:\s*true/.test(text);
  const amp = num(grab(text, /Max charging current:\s*(-?\d+)/));
  const src = [ac && "AC", usb && "USB", wireless && "wireless", dock && "dock"].filter(Boolean).join(", ");
  if (status === 2 || status === 5 || ac || usb || wireless || dock) {
    const mA = amp != null ? ` at ${Math.round(amp / 1000)} mA` : "";
    return R("pass", `Charging${src ? ` over ${src}` : ""}${mA}.`);
  }
  return R("skip", "Not charging — plug in the charger and re-run.");
}

/** Wireless charging specifically. */
export function wirelessCharging(text) {
  if (/Wireless powered:\s*true/.test(text)) return R("pass", "Charging wirelessly.");
  return R("skip", "Place the phone on the wireless pad, then re-run.", "prompt");
}

/** `dumpsys telephony.registry` → signal + service state. */
export function cellular(text) {
  if (/mServiceState=.*mVoiceRegState=1\(OUT_OF_SERVICE\)/.test(text) &&
      !/getRilVoiceRadioTechnology/.test(text)) {
    // fall through to the generic check below
  }
  const outOfService = /mVoiceRegState=1\b|OUT_OF_SERVICE/.test(text) && !/IN_SERVICE/.test(text);
  const dbm = num(grab(text, /-?\d+\s*dBm/) || grab(text, /rsrp=(-?\d+)/) || grab(text, /mDbm=(-?\d+)/));
  const noSim = /mSimState=ABSENT|SIM_STATE_ABSENT/.test(text);
  if (noSim) return R("skip", "No SIM in the phone — put a test SIM in to check signal.", "prompt");
  if (outOfService) return R("fail", "No cellular service (out of service).");
  if (dbm != null) {
    const ok = dbm > -110;
    return R(ok ? "pass" : "fail", `Signal ${dbm} dBm${ok ? "" : " (very weak — check the antenna)"}.`);
  }
  if (/IN_SERVICE/.test(text)) return R("pass", "Registered on the network.");
  return R("skip", "Couldn't read the signal — check manually.");
}

/** `dumpsys wifi` (or `settings get global wifi_on`). */
export function wifi(text) {
  if (/Wi-?Fi is enabled|mWifiState.*ENABLED|curState=(Connected|Enabled)/i.test(text)) {
    const ssid = grab(text, /mWifiInfo.*SSID:\s*"?([^",\n]+)/) || grab(text, /SSID:\s*"?([^",\n]+)/);
    const connected = /mNetworkInfo.*CONNECTED|supplicant_state=COMPLETED/i.test(text);
    return R("pass", connected && ssid && !/unknown|<unknown/i.test(ssid)
      ? `Connected to ${ssid.trim()}.` : "Wi-Fi radio works (turns on, scans).");
  }
  if (/Wi-?Fi is disabled|mWifiState.*DISABLED/i.test(text)) return R("skip", "Wi-Fi is off — turn it on and re-run.", "prompt");
  return R("skip", "Couldn't read Wi-Fi — check manually.");
}

/** `dumpsys bluetooth_manager`. */
export function bluetooth(text) {
  if (/state:\s*(ON|BLE_ON|TURNING_ON)|enabled:\s*true|mState=.*ON/i.test(text)) {
    return R("pass", "Bluetooth is on and working.");
  }
  if (/state:\s*OFF|enabled:\s*false|mState=.*OFF/i.test(text)) return R("skip", "Bluetooth is off — turn it on and re-run.", "prompt");
  return R("skip", "Couldn't read Bluetooth — check manually.");
}

/** `dumpsys nfc`. Not every phone has NFC. */
export function nfc(text) {
  if (/mState=(on|turning_on)|NFC_ON|mIsNfcEnabled=true/i.test(text)) return R("pass", "NFC is on.");
  if (/mState=off|NFC_OFF|mIsNfcEnabled=false/i.test(text)) return R("skip", "NFC is off — turn it on, then tap a test tag.", "prompt");
  if (!text || /Can't find service|no nfc|unknown service/i.test(text)) return R("skip", "No NFC on this phone.");
  return R("skip", "Couldn't read NFC — tap a test tag to check.", "prompt");
}

/**
 * Samsung logs a wet USB port. Checked from a few known places; vendor-specific,
 * so "not found" means "unknown", never "pass".
 */
export function moisture(text) {
  const t = text || "";
  // A "dry / false / not detected" reading wins over the word matching.
  if (/mIsWaterDamage=false|water.?damage[=:\s]*(false|0|no\b)|moisture.*(not detected|none|dry)|HICCUP=0/i.test(t)) {
    return R("pass", "No moisture flagged by the phone.");
  }
  if (/water.?damage|liquid.?damage|moisture.*(detected|present)|\bWET\b|usb_overheat/i.test(t)) {
    return R("fail", "The phone reports moisture / a wet port — dry and inspect before charging.");
  }
  return R("skip", "No moisture sensor reading — check the liquid-damage indicator by eye.", "manual");
}

// Which read-only command feeds each check. The page runs these over adb.
export const SWEEP = [
  { key: "battery", cmd: "dumpsys battery", parse: battery },
  { key: "charge_wired", cmd: "dumpsys battery", parse: charging },
  { key: "charge_wireless", cmd: "dumpsys battery", parse: wirelessCharging },
  { key: "cellular", cmd: "dumpsys telephony.registry", parse: cellular },
  { key: "wifi", cmd: "dumpsys wifi", parse: wifi },
  { key: "bluetooth", cmd: "dumpsys bluetooth_manager", parse: bluetooth },
  { key: "nfc", cmd: "dumpsys nfc", parse: nfc },
  { key: "moisture", cmd: "dumpsys battery; dumpsys usb", parse: moisture, into: "liquid" },
];
