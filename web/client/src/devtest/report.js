// Device-testing report (Phase 1): the one record that a repaired phone was
// tested. Pure — builds the structure, the JSON, and a printable page.
//
// A report is { device, tech, ticket, at, tests: [result] }.
// A result is  { key, name, group, result: "pass"|"fail"|"skip",
//                how: "auto"|"prompt"|"manual", note }.

export const RESULTS = ["pass", "fail", "skip"];
export const HOWS = ["auto", "prompt", "manual"];

// The full test list, in report order. `how` is the default way it's checked
// on this platform; a run can override it (e.g. an auto check that fell back).
export const TESTS = [
  { key: "liquid", name: "Liquid damage", group: "Condition" },
  { key: "display", name: "Display / dead pixels", group: "Screen" },
  { key: "touch", name: "Touch", group: "Screen" },
  { key: "speaker", name: "Loudspeaker", group: "Audio" },
  { key: "earpiece", name: "Earpiece", group: "Audio" },
  { key: "mic", name: "Microphone(s)", group: "Audio" },
  { key: "biometric", name: "Face / fingerprint", group: "Security" },
  { key: "sensors", name: "Motion / proximity sensors", group: "Sensors" },
  { key: "buttons", name: "Volume, power, home", group: "Buttons" },
  { key: "mute", name: "Silence / mute switch", group: "Buttons" },
  { key: "haptics", name: "Vibration / haptics", group: "Buttons" },
  { key: "nfc", name: "NFC", group: "Radios" },
  { key: "charge_wired", name: "Wired charging", group: "Power" },
  { key: "charge_wireless", name: "Wireless charging", group: "Power" },
  { key: "cameras", name: "Cameras", group: "Cameras" },
  { key: "cellular", name: "Cellular signal", group: "Radios" },
  { key: "wifi", name: "Wi-Fi", group: "Radios" },
  { key: "bluetooth", name: "Bluetooth", group: "Radios" },
  { key: "battery", name: "Battery health", group: "Power" },
  { key: "storage", name: "Storage", group: "Condition" },
  { key: "parts", name: "Genuine parts", group: "Condition" },
];

const TEST_BY_KEY = new Map(TESTS.map((t) => [t.key, t]));
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export function blankReport({ device = {}, tech = "", ticket = "", platform = "android", now = new Date() } = {}) {
  return {
    platform,
    device: {
      model: device.model || "", maker: device.maker || "",
      serial: device.serial || "", imei: device.imei || "",
      os: device.os || "", name: device.name || "",
    },
    tech, ticket, at: now.toISOString(),
    tests: TESTS.map((t) => ({ ...t, result: "skip", how: "manual", note: "" })),
  };
}

/** Set one test's outcome. Unknown keys and bad values are rejected. */
export function setResult(report, key, { result, how, note } = {}) {
  const row = report.tests.find((t) => t.key === key);
  if (!row || !TEST_BY_KEY.has(key)) throw new Error(`unknown test: ${key}`);
  if (result !== undefined) {
    if (!RESULTS.includes(result)) throw new Error(`bad result: ${result}`);
    row.result = result;
  }
  if (how !== undefined) {
    if (!HOWS.includes(how)) throw new Error(`bad how: ${how}`);
    row.how = how;
  }
  if (note !== undefined) row.note = String(note);
  return row;
}

export function summary(report) {
  const s = { pass: 0, fail: 0, skip: 0, total: report.tests.length };
  for (const t of report.tests) s[t.result]++;
  s.tested = s.pass + s.fail;
  s.passed = s.fail === 0 && s.tested > 0;
  return s;
}

export function reportJson(report) {
  return JSON.stringify({ ...report, summary: summary(report) }, null, 2);
}

/** A stable file name: model + serial + date. */
export function reportName(report, ext) {
  const d = report.at.slice(0, 10);
  const who = (report.device.model || "device").replace(/[^\w.-]+/g, "-");
  const id = (report.device.serial || report.device.imei || "").slice(-6);
  return `device-test-${who}${id ? "-" + id : ""}-${d}.${ext}`;
}

const BADGE = { pass: "PASS", fail: "FAIL", skip: "—" };

/** Printable page (Save as PDF for the customer). */
export function reportHtml(report) {
  const s = summary(report);
  const d = new Date(report.at);
  const kv = (k, v) => v ? `<div><span>${esc(k)}</span>${esc(v)}</div>` : "";
  const rows = report.tests.map((t) =>
    `<tr class="${t.result}"><td>${esc(t.name)}</td>` +
    `<td class="r"><b>${BADGE[t.result]}</b></td>` +
    `<td class="h">${esc(t.how)}</td><td>${esc(t.note)}</td></tr>`).join("");
  const verdict = s.fail ? `${s.fail} FAILED` : s.tested ? "All checks passed" : "Not tested";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Device test ${esc(report.device.model || "")} ${esc(d.toISOString().slice(0, 10))}</title>
<style>body{font:14px/1.5 system-ui,sans-serif;max-width:780px;margin:24px auto;padding:0 16px;color:#101828}
h1{font-size:20px;margin:0 0 2px}.sub{color:#667085;margin:0 0 14px}
.meta{display:grid;grid-template-columns:1fr 1fr;gap:2px 20px;margin:12px 0;font-size:13px}
.meta span{color:#667085;display:inline-block;min-width:92px}
.v{display:inline-block;padding:4px 12px;border-radius:6px;font-weight:700;margin:6px 0}
.v.ok{background:#ECFDF3;color:#067647}.v.bad{background:#FEF3F2;color:#B42318}.v.none{background:#F2F4F7;color:#475467}
table{border-collapse:collapse;width:100%;margin-top:10px;font-size:13px}
td{border-bottom:1px solid #EAECF0;padding:6px 8px;vertical-align:top}
.r{width:60px;text-align:center}.h{width:70px;color:#667085}
tr.pass .r b{color:#067647}tr.fail .r b{color:#B42318}tr.skip .r b{color:#98A2B3}
.foot{color:#98A2B3;font-size:12px;margin-top:16px}</style></head><body>
<h1>Device test report</h1><p class="sub">${esc(d.toLocaleString("en-AU", { dateStyle: "long", timeStyle: "short" }))}</p>
<div class="v ${s.fail ? "bad" : s.tested ? "ok" : "none"}">${esc(verdict)} · ${s.pass} passed, ${s.fail} failed, ${s.skip} not tested</div>
<div class="meta">${kv("Model", [report.device.maker, report.device.model].filter(Boolean).join(" "))}
${kv("OS", report.device.os)}${kv("Serial", report.device.serial)}${kv("IMEI", report.device.imei)}
${kv("Tech", report.tech)}${kv("Ticket", report.ticket)}</div>
<table><tbody>${rows}</tbody></table>
<p class="foot">Checked = auto (the computer decided), prompt (tech confirmed), or manual (tech ticked).
Nothing was installed on the phone.</p></body></html>`;
}
