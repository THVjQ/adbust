// The Android "reset a locked phone" guide: a computer can't do it, so this is
// the right steps per make. Pure data + a small renderer.

const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const k of kids) if (k != null) n.append(k);
  return n;
};

// Recovery-mode / Download-mode button combos. These are the usual ones; the
// guide tells the tech to search the exact model if a combo doesn't match.
export const MAKES = {
  samsung: {
    name: "Samsung Galaxy",
    keep: "samsung",
    recovery: ["Turn the phone off.",
      "Hold <b>Volume Up + Side (power)</b> together until the Samsung logo appears, then let go.",
      "That's recovery mode."],
    download: "Download mode (to read the FRP lock): turn it off, hold <b>Volume Down + Volume Up</b> together, then plug the USB cable into a computer. The warning screen shows <b>FRP LOCK: ON/OFF</b>.",
  },
  pixel: {
    name: "Google Pixel / Nexus",
    recovery: ["Turn the phone off.",
      "Hold <b>Power + Volume Down</b> until the bootloader screen (a robot/menu) appears.",
      "Press <b>Volume Down</b> until it says <b>Recovery mode</b>, then press <b>Power</b> to pick it."],
  },
  xiaomi: {
    name: "Xiaomi / Redmi / POCO",
    recovery: ["Turn the phone off.",
      "Hold <b>Power + Volume Up</b> until the logo, then release."],
  },
  oppo: {
    name: "OPPO / realme / OnePlus",
    recovery: ["Turn the phone off.",
      "Hold <b>Power + Volume Down</b> until the recovery menu appears.",
      "On some models, pick the language first."],
  },
  motorola: {
    name: "Motorola",
    recovery: ["Turn the phone off.",
      "Hold <b>Power + Volume Down</b> until the bootloader menu, then <b>Volume Down</b> to <b>Recovery</b> and <b>Power</b> to pick it."],
  },
  other: {
    name: "Other / not sure",
    recovery: ["Turn the phone off.",
      "Hold <b>Power + Volume Down</b> together until something appears (try <b>Volume Up</b> instead if that doesn't work).",
      "If there's a menu, choose <b>Recovery</b>. Otherwise search “<i>make model</i> recovery mode”."],
  },
};

const KEEP = {
  samsung: [
    "Samsung's <b>Remote unlock</b> removes the screen lock and <b>keeps everything</b> — but only if the customer turned it on earlier and knows their Samsung account.",
    "Go to <b>smartthingsfind.samsung.com</b> (or the SmartThings Find app on another phone) and sign in with the <b>customer's Samsung account</b>.",
    "Pick this phone → <b>Unlock</b>. It clears the PIN/pattern/password with the data intact.",
    "If there's no <b>Unlock</b> button, Remote unlock wasn't switched on — then the only ways in erase the phone (below).",
  ],
  other: [
    "On non-Samsung phones there's <b>no keep-the-data unlock</b>. The screen lock encrypts the storage, so any reset wipes it.",
    "If the customer knows their Google account, that's still useful: it gets past the lock <i>after</i> the reset and restores their apps, contacts, photos and more from the Google backup.",
  ],
};

const REMOTE = {
  samsung: [
    "<b>Samsung:</b> smartthingsfind.samsung.com → pick the phone → <b>Erase</b> (needs the customer's Samsung account).",
    "<b>Any Android:</b> google.com/android/find → pick the phone → <b>Factory reset</b> (needs the Google account on the phone).",
  ],
  other: [
    "<b>Google Find Hub:</b> google.com/android/find → sign in with the <b>account that's on the phone</b> → pick it → <b>Factory reset</b>. No buttons needed.",
  ],
};

export function renderAndroid(root, make) {
  const m = MAKES[make] || MAKES.other;
  const keep = KEEP[m.keep === "samsung" ? "samsung" : "other"];
  const remote = REMOTE[m.keep === "samsung" ? "samsung" : "other"];

  root.querySelector("#keep-body").replaceChildren(
    el("ol", {}, ...keep.map((t) => { const li = el("li"); li.innerHTML = t; return li; })));

  const frp = root.querySelector("#frp-check");
  frp.innerHTML = m.download
    ? m.download
    : "Most non-Samsung phones don't show the lock state anywhere — assume the Google account will be needed after a reset.";

  root.querySelector("#remote-wipe").replaceChildren(
    ...remote.map((t) => { const li = el("li"); li.innerHTML = t; return li; }));

  root.querySelector("#button-steps").replaceChildren(
    ...m.recovery.map((t) => { const li = el("li"); li.innerHTML = t; return li; }));
}

export function fillMakes(select) {
  select.replaceChildren(...Object.entries(MAKES).map(([k, v]) =>
    el("option", { value: k }, v.name)));
}
