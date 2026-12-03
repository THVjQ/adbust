// The customer report: one self-contained HTML file (download it, or print it
// to PDF). Built entirely in the browser; nothing is sent to the server.

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export const ACTIONS = {
  CRITICAL: "Do not remove. Keep the phone as it is and refer to an expert service.",
  HIGH: "Remove (after the safety check with the customer).",
  MEDIUM: "Ask the customer. Remove if they don't recognise it.",
  INFO: "Review with the customer.",
};

export function actionFor(f, platform) {
  if (f.action) return f.action;
  if (f.level === "CRITICAL") return ACTIONS.CRITICAL;
  if (platform === "ios") {
    if (f.kind === "profile")
      return "Settings → General → VPN & Device Management → tap the profile → Remove.";
    if (f.kind === "app")
      return "Delete the app: touch and hold its icon → Remove App → Delete App.";
    if (f.key === "supervised")
      return "Ask the customer. A personal phone shouldn't be managed; erasing " +
             "and setting up fresh removes supervision (back up first).";
    return ACTIONS[f.level];
  }
  if (f.kind === "device") {
    return {
      playprotect: "Turn Play Protect back on in the Play Store.",
      unknownsources: "Settings → Apps → Special access → Install unknown apps: turn off.",
      proxy: "Remove the proxy from the Wi-Fi network settings.",
      root: "Unrooting needs a firmware re-flash; treat app results with caution.",
    }[f.key] || ACTIONS[f.level];
  }
  return ACTIONS[f.level];
}

export const CHECKLISTS = {
  android: [
    "Google account → Security → Your devices: sign out any device the customer doesn't recognise.",
    "Change the Google account password and turn on 2-Step Verification (with the customer's own phone number).",
    "Google Maps → profile → Location sharing: stop sharing with anyone unexpected.",
    "Settings → Accounts: remove accounts the customer didn't add.",
    "Settings → Security → Fingerprints / Face and Smart Lock (trusted devices): remove any not theirs.",
    "Find My Device / Samsung Find: check which account the phone is registered to.",
    "Family Link: if the phone is supervised as a child's, check who the parent account is.",
    "Change the phone's screen lock PIN if someone else may know it.",
  ],
  iosAdware: [
    "VPN & Device Management: remove any configuration profile the customer doesn't recognise.",
    "Calendar: delete any subscribed calendar the customer didn't add (spam events).",
    "Safari: Clear History and Website Data; turn on Block Pop-ups and Fraudulent Website Warning.",
    "Safari → Advanced → Website Data: Remove All.",
  ],
  ios: [
    "Settings → Privacy & Security → Safety Check: run Manage Sharing & Access (or Emergency Reset if the customer is at risk).",
    "Settings → [name] → scroll down: sign out any device the customer doesn't recognise.",
    "Find My → People: stop sharing location with anyone unexpected.",
    "Settings → General → VPN & Device Management: there should be nothing here on a personal phone.",
    "Settings → Face ID & Passcode: check for an Alternate Appearance the customer didn't set up.",
    "Change the Apple ID password, and check trusted phone numbers and recovery contacts.",
    "Change the phone's passcode if someone else may know it.",
    "Settings → [name] → iCloud: someone with the Apple ID password can read iCloud backups, photos and messages without touching the phone.",
  ],
};

export const LIMITS = {
  android: [
    "Checks installed apps and settings against public indicator lists and red-flag patterns. It does not find every threat.",
    "A rooted phone, or spyware delivered through an exploit, can hide from app-level checks.",
    "Network indicators (spyware servers) need a forensic tool such as MVT/androidqf and aren't checked here.",
    "Account-level access (someone who knows the Google password) isn't visible on the phone: see the checklist.",
  ],
  ios: [
    "iPhone apps can't be inspected as deeply as Android ones. The quick scan checks apps, profiles and management, not app behaviour.",
    "The deep scan (MVT) looks for known spyware traces in a backup. Not every spyware leaves traces there.",
    "Most iPhone stalking happens through the Apple ID (iCloud), not an app: the checklist matters as much as the scan.",
  ],
};

const LEVEL_COLOR = {
  CRITICAL: "#7f1d1d", HIGH: "#b42318", MEDIUM: "#b54708", INFO: "#475467",
  CLEAN: "#067647",
};

/**
 * r = {platform:"android"|"ios", device:{...}, when:Date, verdict:{level,text},
 *      findings:[...], checked:[...], actions:[{when,label,detail,ok}],
 *      indicators:{built, sources}, ack:Set<key>, removed:Set<key>,
 *      deep: {state, matches} | null, shop: "" }
 */
export function buildReport(r) {
  const when = r.when || new Date();
  const date = when.toLocaleString("en-AU", { dateStyle: "long", timeStyle: "short" });
  const dev = r.device || {};
  const devRows = Object.entries({
    "Device": dev.model, "Name": dev.name, [r.platform === "ios" ? "iOS" : "Android"]: dev.os,
    "Security patch": dev.patch, "Serial": dev.serial,
  }).filter(([, v]) => v);
  const rows = (r.findings || []).map((f) => {
    const state = r.removed?.has(f.key) ? "Removed"
                : r.ack?.has(f.key) ? (f.kind === "device" ? "Left as is, checked with the customer"
                                                           : "Customer confirmed it is theirs") : "";
    return `<tr>
      <td><span class="lv" style="background:${LEVEL_COLOR[f.level]}">${esc(f.level)}</span></td>
      <td><b>${esc(f.label)}</b>${f.pkg && f.pkg !== f.label ? `<br><code>${esc(f.pkg)}</code>` : ""}</td>
      <td>${f.reasons.map((x) => `<div>${esc(x)}</div>`).join("")}</td>
      <td>${esc(state || actionFor(f, r.platform))}</td></tr>`;
  }).join("");
  const actions = (r.actions || []).map((a) =>
    `<li>${esc(new Date(a.when).toLocaleTimeString("en-AU"))} — ${a.ok ? "✓" : "✗"} ` +
    `<b>${esc(a.label)}</b>${a.detail ? `: ${esc(a.detail)}` : ""}</li>`).join("");
  const v = r.verdict || { level: "CLEAN", text: "" };
  const ind = r.indicators || {};
  const srcOk = (ind.sources || []).filter((s) => s.ok).length;
  const critical = (r.findings || []).some((f) => f.level === "CRITICAL");

  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Phone security check — ${esc(dev.model || "")} — ${esc(when.toISOString().slice(0, 10))}</title>
<style>
  body{font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;color:#101828;max-width:900px;margin:24px auto;padding:0 16px;background:#fff}
  h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:24px 0 8px;border-bottom:1px solid #eaecf0;padding-bottom:4px}
  .muted{color:#475467}.verdict{border-radius:8px;padding:12px 14px;color:#fff;font-weight:600;margin:16px 0}
  table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #eaecf0;padding:6px 8px;vertical-align:top;text-align:left}
  th{font-size:12px;text-transform:uppercase;color:#475467}code{font-size:12px;color:#475467;word-break:break-all}
  .lv{color:#fff;border-radius:4px;padding:1px 6px;font-size:11px;font-weight:700}
  .kv td:first-child{color:#475467;width:160px}.box{border:2px solid #7f1d1d;border-radius:8px;padding:10px 14px;margin:12px 0}
  ul{margin:4px 0;padding-left:20px}li{margin:2px 0}
  @media print{body{margin:0}.verdict,.lv{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
</style></head><body>
<h1>Phone security check</h1>
<div class="muted">${esc(r.shop || "")}${r.shop ? " · " : ""}${esc(date)}</div>
<div class="verdict" style="background:${LEVEL_COLOR[v.level] || "#475467"}">${esc(v.text)}</div>
${critical ? `<div class="box"><b>Possible mercenary spyware.</b> This phone should be kept exactly as it
is — don't uninstall, reset or update it. Contact the
<a href="https://securitylab.amnesty.org/get-help/">Amnesty International Security Lab</a> or the
<a href="https://www.accessnow.org/help/">Access Now Digital Security Helpline</a> (help@accessnow.org).</div>` : ""}
<h2>Device</h2><table class="kv">${devRows.map(([k, val]) =>
  `<tr><td>${esc(k)}</td><td>${esc(val)}</td></tr>`).join("")}</table>
<h2>Findings</h2>
${rows ? `<table><tr><th>Risk</th><th>Item</th><th>Why</th><th>Action / outcome</th></tr>${rows}</table>`
       : `<p>Nothing flagged.</p>`}
${r.deep ? `<h2>Deep scan (MVT)</h2><p>${esc(r.deep.text)}</p>` : ""}
<h2>What was checked</h2><ul>${(r.checked || []).map((c) => `<li>${esc(c)}</li>`).join("")}</ul>
<p class="muted">Indicator lists: ${srcOk} source${srcOk === 1 ? "" : "s"}
(Echap stalkerware indicators and the Mobile Verification Toolkit set from Amnesty
International, Citizen Lab and others)${ind.built ? `, updated ${esc(new Date(ind.built).toLocaleDateString("en-AU", { dateStyle: "long" }))}` : ""}.</p>
${actions ? `<h2>Actions taken</h2><ul>${actions}</ul>` : ""}
${r.platform === "ios" ? `<h2>Remove pop-ups &amp; ads</h2><ul>${CHECKLISTS.iosAdware.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>` : ""}
<h2>Please also check</h2><ul>${(CHECKLISTS[r.platform] || []).map((c) =>
  `<li>${esc(c)}</li>`).join("")}</ul>
<h2>Limits of this check</h2><ul>${(LIMITS[r.platform] || []).map((c) =>
  `<li>${esc(c)}</li>`).join("")}</ul>
<h2>If you feel unsafe</h2>
<p>In Australia, 1800RESPECT (1800 737 732) is free and open 24/7. In an emergency call 000.
The eSafety Commissioner (esafety.gov.au) has guides on technology-facilitated abuse.</p>
<p class="muted">No customer data was kept by the shop's tool beyond this report.</p>
</body></html>`;
}

export function downloadReport(html, name) {
  const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// Print through a hidden iframe: no popup blocker, and "Save as PDF" in the
// print dialog gives the PDF.
export function printReport(html) {
  const f = Object.assign(document.createElement("iframe"),
    { style: "position:fixed;width:0;height:0;border:0;right:0;bottom:0" });
  document.body.append(f);
  f.contentDocument.open();
  f.contentDocument.write(html);
  f.contentDocument.close();
  setTimeout(() => {
    f.contentWindow.focus();
    f.contentWindow.print();
    setTimeout(() => f.remove(), 60000);
  }, 250);
}

export const reportName = (model, when = new Date()) =>
  `security-check-${String(model || "phone").replace(/[^\w-]+/g, "-")}-` +
  `${when.toISOString().slice(0, 10)}.html`;
