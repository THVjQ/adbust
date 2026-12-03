// What can go where. Pure, so it's tested.
//
// src: "android" | "iphone"      dst: "android" | "iphone" | "folder"

export const CATS = ["photos", "whatsapp", "contacts", "messages", "calls", "calendar", "music", "files", "apps"];

export const TITLES = {
  photos: "Photos & videos", whatsapp: "WhatsApp", contacts: "Contacts", messages: "Text messages",
  calls: "Call history", calendar: "Calendar", music: "Music & audio",
  files: "Downloads & documents", apps: "Apps",
};

/** → {can: "yes"|"partial"|"no", note} */
export function capability(src, dst, cat) {
  const Y = (note = "") => ({ can: "yes", note });
  const P = (note) => ({ can: "partial", note });
  const N = (note) => ({ can: "no", note });
  const toIphone = dst === "iphone";
  switch (cat) {
    case "photos":
      if (toIphone) return P("Saved into the iPhone's Photos in batches: tap Save on the iPhone for each batch. Best for a few hundred; for thousands, Google Photos or iCloud is quicker.");
      if (src === "iphone" && dst === "folder") return Y("iPhone HEIC photos are saved as JPG so any computer opens them.");
      if (src === "iphone") return Y("Only photos actually stored on the iPhone. With iCloud \"Optimise Storage\" on, many are only in iCloud.");
      return Y();
    case "whatsapp":
      if (src === "iphone") return N("A computer can't read WhatsApp off an iPhone. iPhone to iPhone: \"Copy the whole iPhone\" includes it. To Android: WhatsApp → Settings → Chats → Transfer chats.");
      if (toIphone) return N("WhatsApp moves to an iPhone with Apple's \"Move to iOS\" app while the iPhone is being set up, or WhatsApp → Settings → Chats → Transfer chats.");
      if (dst === "android") return Y("Installs WhatsApp on the new phone if needed, copies the chat backup and every photo, video, voice message and document, then opens WhatsApp ready to restore: verify the number and tap Restore.");
      return Y("Photos, videos, voice messages and documents as normal files. The chat backup is encrypted: only WhatsApp can read it, by restoring it onto a phone.");
    case "contacts":
      if (toIphone) return Y("The iPhone shows them all: tap \"Add All Contacts\".");
      if (src === "android" && dst === "android") return Y("Contacts in the customer's Google account come back by signing in to Google on the new phone, so only the ones saved on the phone itself are copied by default.");
      if (dst === "android") return Y("Added straight into the new phone's Contacts.");
      return Y();
    case "messages":
      if (toIphone) return src === "iphone"
        ? N("Use \"Copy the whole iPhone\" above, or iCloud. An iPhone won't accept old texts any other way.")
        : P("An iPhone won't accept old texts from Android. A readable copy is saved to the Files app. To move them properly, use Apple's \"Move to iOS\" app while setting up the iPhone.");
      if (dst === "android") return P("Put back with the free \"SMS Backup & Restore\" app on the new phone (steps at the end). " +
        (src === "iphone" ? "Group chats and photos stay in the readable copy only." : "Picture/group (MMS) messages aren't included."));
      return Y(src === "android" ? "Text (SMS) messages. Picture and group (MMS) messages aren't included." : "Includes iMessages, group chats and their photos.");
    case "calls":
      if (toIphone) return N("An iPhone doesn't allow adding call history.");
      if (dst === "android") return P("Put back with the \"SMS Backup & Restore\" app, like the messages.");
      return Y();
    case "calendar":
      if (toIphone) return Y("The iPhone offers to \"Add All\" events. Calendars in a Google or iCloud account come back by signing in, so they're left out.");
      if (dst === "android") return P("Saved as a calendar file in Download: open it on the phone to import (Samsung Calendar does this; with Google Calendar, import it at calendar.google.com).");
      return Y();
    case "music":
      if (src === "iphone") return N("iPhone music can't be copied off. Apple Music and iTunes purchases download again with the customer's Apple ID.");
      if (toIphone) return P("Goes into the Files app, not the Music app.");
      return Y();
    case "files":
      if (src === "iphone") return N("Files on an iPhone live in iCloud Drive or inside apps, which a computer can't reach. Signing in to iCloud (or the app) on the new phone brings them back.");
      if (toIphone) return P("Saved into the Files app.");
      return Y();
    case "apps":
      if (src === "android" && dst === "android") return Y("Copies the apps themselves (not their logins or data). Apps from the Play Store can also just be installed again.");
      return P("A list of the apps with store links, to install them again. Apps can't be moved between Android and iPhone.");
    default:
      return N("");
  }
}

/** Which categories to tick by default. */
export function defaults(src, dst) {
  return CATS.filter((c) => {
    const k = capability(src, dst, c).can;
    if (k === "no") return false;
    if (c === "apps") return src === "android" && dst === "android" ? false : dst === "folder";
    if (c === "calls" && dst === "iphone") return false;
    return true;
  });
}

/** Can the iPhone → iPhone full copy be offered? */
export const cloneOffered = (src, dst) => src === "iphone" && dst === "iphone";

/** The "do these on the phones too" list for the end. */
export function checklist(src, dst) {
  const L = [];
  if (dst !== "folder") {
    if (src !== dst) {
      L.push("<b>WhatsApp:</b> on the old phone, WhatsApp → Settings → Chats → Transfer chats, then follow it on the new phone (same Wi-Fi). It's the only way to move WhatsApp chats between Android and iPhone.");
    } else {
      L.push(src === "android"
        ? "<b>WhatsApp:</b> if it was copied here, open WhatsApp on the new phone, verify the customer's number and tap <b>Restore</b>. Otherwise: Settings → Chats → Transfer chats on the old phone."
        : "<b>WhatsApp:</b> Settings → Chats → Transfer chats, or Chat Backup to iCloud then restore on the new iPhone.");
    }
    L.push(dst === "android"
      ? "<b>Google account:</b> sign in on the new phone. Google Contacts, Calendar, Photos backup, Gmail and Play Store apps come back from there."
      : "<b>Apple ID:</b> sign in on the new iPhone. iCloud contacts, calendars, photos, notes and App Store apps come back from there.");
    if (src === "android" && dst === "iphone")
      L.push("<b>Text messages and full Android data:</b> Apple's free \"Move to iOS\" app copies texts, photos and more, but only while the iPhone is being set up (before the Home Screen). If the iPhone is already set up, it has to be erased to use it.");
    if (src === "iphone" && dst === "android")
      L.push("<b>Turn off iMessage before the SIM moves:</b> Settings → Apps → Messages → iMessage off (and FaceTime). Otherwise texts from iPhone users keep going to the old phone. If the iPhone is already gone, deregister at selfsolve.apple.com/deregister-imessage.");
    if (dst === "android")
      L.push("<b>Texts and call history:</b> on the new phone install <b>SMS Backup &amp; Restore</b> (SyncTech) from the Play Store → Restore → choose the file in the <i>SMSBackupRestore</i> folder → allow it to be the SMS app for the restore → afterwards set Messages back as the default.");
  }
  L.push("<b>Authenticator apps</b> (Google/Microsoft Authenticator, bank security apps): move these with their own export/transfer option <i>before</i> the old phone is wiped, or the customer can be locked out of accounts.");
  L.push("<b>Banking apps</b> usually need to be registered again on a new phone.");
  L.push("<b>eSIM:</b> the phone company moves it; most have a transfer option in the phone's settings or their app.");
  L.push("<b>Don't wipe the old phone</b> until the customer has checked everything is on the new one.");
  return L;
}
