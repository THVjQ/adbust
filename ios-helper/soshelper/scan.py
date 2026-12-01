"""iOS quick-scan analysis: pure functions over what the iPhone reported.

Findings have the same shape as the Android scanner's, so the page renders
both with one table:
    {key, kind, level, label, pkg, reasons: [...], action}
"""

import re

# Jailbreak tools and package managers. Most iPhone stalkerware that reads
# messages (mSpy "premium", FlexiSPY, ...) needs a jailbreak.
JAILBREAK = {
    "com.saurik.Cydia": "Cydia", "org.coolstar.SileoStore": "Sileo",
    "org.coolstar.sileo": "Sileo", "xyz.willy.Zebra": "Zebra",
    "com.tigisoftware.Filza": "Filza", "com.opa334.TrollStore": "TrollStore",
    "com.opa334.Dopamine": "Dopamine", "science.xnu.undecimus": "unc0ver",
    "com.electrateam.chimera": "Chimera", "org.coolstar.electra": "Electra",
    "org.coolstar.taurine": "Taurine", "org.palera1n.palera1n": "palera1n",
    "com.samiiau.loader": "checkra1n loader", "kr.xsf1re.vnodebypass": "vnodebypass",
    "com.ichitaso.otadisabler": "OTA disabler", "me.apptapp.installer": "Installer",
}
# Tools that sideload apps without a jailbreak.
SIDELOADERS = {
    "com.rileytestut.AltStore": "AltStore", "com.SideStore.SideStore": "SideStore",
    "com.rileytestut.Delta": None,  # an emulator from AltStore, harmless
}
APP_STORE_SIGNERS = ("Apple iPhone OS Application Signing",)
RISKY_PROFILE = re.compile(
    r"mdm|vpn|proxy|certificate|\bcert\b|\bca\b|root|supervis|manag|monitor|"
    r"filter|track|spy", re.I)

LEVEL_RANK = {"CRITICAL": 4, "HIGH": 3, "MEDIUM": 2, "INFO": 1}


def _worse(a, b):
    return a if LEVEL_RANK[a] >= LEVEL_RANK[b] else b


class Findings:
    def __init__(self):
        self.items = {}

    def add(self, key, level, label, reason, **extra):
        f = self.items.get(key)
        if not f:
            f = {"key": key, "level": level, "label": label, "reasons": [],
                 **extra}
            self.items[key] = f
        f["level"] = _worse(f["level"], level)
        if reason not in f["reasons"]:
            f["reasons"].append(reason)
        return f

    def sorted(self):
        return sorted(self.items.values(),
                      key=lambda f: (-LEVEL_RANK[f["level"]], f["label"].lower()))


def device_summary(info):
    return {
        "name": info.get("DeviceName", ""),
        "model": info.get("ProductType", ""),
        "marketing": info.get("MarketingName") or info.get("ProductType", ""),
        "ios": info.get("ProductVersion", ""),
        "build": info.get("BuildVersion", ""),
        "serial": info.get("SerialNumber", ""),
    }


def signer_kind(app):
    """app_store | testflight | enterprise | developer | unknown"""
    signer = str(app.get("SignerIdentity") or "")
    if any(s in signer for s in APP_STORE_SIGNERS) and not app.get("ProfileValidated"):
        return "app_store"
    if "TestFlight" in signer or app.get("IsBetaApp"):
        return "testflight"
    if signer.startswith("iPhone Distribution") or signer.startswith("Apple Distribution"):
        return "enterprise"
    if signer.startswith(("iPhone Developer", "Apple Development")) or \
            app.get("ProfileValidated"):
        return "developer"
    if not signer and app.get("ApplicationType") == "User":
        # Newer iOS often omits SignerIdentity for App Store apps; an App
        # Store receipt (iTunesMetadata / storefront) says where it came from.
        if app.get("iTunesMetadata") or app.get("ApplicationDSID") or \
                app.get("StoreCohortMetadata"):
            return "app_store"
        return "unknown"
    return "app_store" if not signer else "unknown"


def analyse(info, apps, profiles, cloud, iocs=None):
    """info: lockdown values; apps: {bundle: attrs}; profiles: GetProfileList
    reply; cloud: cloud configuration; iocs: the page's compiled indicator doc
    (optional; bundle ids are matched against its `app` table)."""
    f = Findings()
    iocs = iocs or {}
    fams = iocs.get("families") or []
    app_iocs = iocs.get("app") or {}
    prof_iocs = iocs.get("profile") or {}

    user_apps = 0
    for bundle, a in (apps or {}).items():
        a = a or {}
        name = a.get("CFBundleDisplayName") or a.get("CFBundleName") or bundle
        typ = a.get("ApplicationType", "")
        base = {"kind": "app", "pkg": bundle}
        if typ == "User":
            user_apps += 1

        i = app_iocs.get(bundle)
        if i is not None and i < len(fams):
            fam = fams[i]
            level = {"spyware": "CRITICAL", "stalkerware": "HIGH"}.get(
                fam["kind"], "MEDIUM")
            what = {"spyware": "mercenary spyware",
                    "stalkerware": "known stalkerware"}.get(
                fam["kind"], "a monitoring app")
            g = f.add(bundle, level, name,
                      f'Matches {what} "{fam["name"]}" by app identifier '
                      f'({fam["source"]}).', **base)
            g["family"] = fam["name"]
            g["ioc"] = fam["kind"]

        if bundle in JAILBREAK:
            f.add(bundle, "HIGH", name,
                  f"{JAILBREAK[bundle]} is a jailbreak tool. A jailbroken iPhone "
                  "can run spyware that this scan cannot see.", **base)
            continue
        if SIDELOADERS.get(bundle):
            f.add(bundle, "MEDIUM", name,
                  f"{SIDELOADERS[bundle]} installs apps from outside the App "
                  "Store. Check the customer set it up.", **base)
            continue
        if typ != "User":
            continue
        kind = signer_kind(a)
        if kind == "enterprise":
            f.add(bundle, "MEDIUM", name,
                  "Installed with an enterprise certificate, outside the App "
                  "Store. Normal for a work app; otherwise suspicious.", **base)
        elif kind == "developer":
            f.add(bundle, "HIGH", name,
                  "Sideloaded with a developer certificate, outside the App "
                  "Store. Ordinary customers almost never have these.", **base)
        elif kind == "unknown":
            f.add(bundle, "MEDIUM", name,
                  "Couldn't confirm this app came from the App Store.", **base)

    # Configuration profiles: MDM, VPN, proxies and root certificates can
    # route or read all traffic. Any profile is worth asking about.
    meta = (profiles or {}).get("ProfileMetadata") or {}
    manifest = (profiles or {}).get("ProfileManifest") or {}
    for ident in (profiles or {}).get("OrderedIdentifiers") or list(meta):
        m = meta.get(ident) or {}
        name = m.get("PayloadDisplayName") or ident
        org = m.get("PayloadOrganization") or ""
        desc = (manifest.get(ident) or {}).get("Description") or \
            m.get("PayloadDescription") or ""
        text = " ".join([ident, name, org, desc])
        base = {"kind": "profile", "pkg": ident, "org": org}
        if prof_iocs.get(ident) is not None or prof_iocs.get(m.get("PayloadUUID", "")) is not None:
            f.add(f"profile:{ident}", "CRITICAL", name,
                  "This configuration profile matches a mercenary-spyware "
                  "indicator.", **base)
        if m.get("PayloadRemovalDisallowed") or RISKY_PROFILE.search(text):
            f.add(f"profile:{ident}", "HIGH", name,
                  f"Configuration profile{f' from {org}' if org else ''} that "
                  "can manage the phone or route/inspect its traffic (MDM, "
                  "VPN, proxy or certificate). Remove it unless the customer's "
                  "work or school put it there.", **base)
        else:
            f.add(f"profile:{ident}", "MEDIUM", name,
                  f"Configuration profile installed{f' by {org}' if org else ''}. "
                  "Check the customer recognises it.", **base)

    cloud = cloud or {}
    if cloud.get("IsSupervised") or cloud.get("ConfigurationURL") or \
            cloud.get("IsMDMUnremovable"):
        org = cloud.get("OrganizationName") or "an organisation"
        f.add("supervised", "HIGH",
              "Phone is supervised / enrolled in management",
              f"This iPhone is managed by {org}. A supervised phone can be "
              "monitored and controlled remotely. Fine for a work phone the "
              "customer knows about; a personal phone should never be.",
              kind="device", org=org)

    ios = str(info.get("ProductVersion") or "")
    try:
        major = int(ios.split(".")[0])
    except ValueError:
        major = 0
    if major and major < 17:
        f.add("ios-old", "INFO", "Old iOS version",
              f"iOS {ios} no longer gets all security fixes. Update if the "
              "phone allows it.", kind="device")

    items = f.sorted()
    counts = {l: sum(1 for x in items if x["level"] == l) for l in LEVEL_RANK}
    return {"device": device_summary(info), "findings": items,
            "stats": {"apps": len(apps or {}), "userApps": user_apps,
                      "profiles": len(meta), "counts": counts,
                      "supervised": bool(cloud.get("IsSupervised"))}}


def mvt_findings(output_dir):
    """Read MVT's *_detected.json files: every one is an indicator match."""
    import json
    from pathlib import Path
    f = Findings()
    total = 0
    for p in sorted(Path(output_dir).glob("*_detected.json")):
        try:
            rows = json.loads(p.read_text("utf-8"))
        except (OSError, ValueError):
            continue
        if not rows:
            continue
        rows = rows if isinstance(rows, list) else [rows]
        total += len(rows)
        module = p.name[:-len("_detected.json")]
        names = sorted({str((r.get("matched_indicator") or {}).get("name")
                            or (r.get("matched_indicator") or {}).get("value")
                            or "") for r in rows if isinstance(r, dict)} - {""})
        # Echap's stalkerware set is one of MVT's sources: a match there is
        # stalkerware (HIGH), anything else is mercenary spyware (CRITICAL).
        files = {str((r.get("matched_indicator") or {}).get("stix2_file_name")
                     or "") for r in rows if isinstance(r, dict)}
        level = "HIGH" if files and all("stalkerware" in x.lower()
                                        for x in files) else "CRITICAL"
        f.add(f"mvt:{module}", level, f"MVT: {module}",
              f"{len(rows)} match{'es' if len(rows) != 1 else ''} against "
              "mercenary-spyware/stalkerware indicators"
              + (f" ({', '.join(names[:5])})" if names else "") + ".",
              kind="mvt")
    return {"findings": f.sorted(), "matches": total}
