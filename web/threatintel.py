"""Threat-scan indicators: stalkerware and mercenary-spyware IOCs, compiled
into one small JSON document the browser can match a phone against.

Sources (all public, fetched at most once a day and cached):

* mvt-project/mvt-indicators `indicators.yaml` -- the index MVT itself uses.
  It lists every STIX2 file MVT checks, including:
    - AssoEchap/stalkerware-indicators `generated/stalkerware.stix2`
      (stalkerware + "watchware": package names, signing-cert SHA-1s, APK
      SHA-256s, C2 domains)
    - Amnesty / Citizen Lab / Google / Lookout mercenary-spyware sets
      (Pegasus, Predator, RCS Lab, NoviSpy, ...)

What a phone can be matched on without root or a full forensic pull is the
installed app: its package name, its signing certificate, and its APK hash.
Those are what this keeps. Domains, process names and file paths need a
forensic tool (MVT / androidqf) and are counted, not shipped.

    python3 web/threatintel.py build out.json   # refresh the bundled snapshot

Standard library only.
"""

import json
import re
import sys
import urllib.request
from datetime import datetime, timezone

INDEX_URL = ("https://raw.githubusercontent.com/mvt-project/mvt-indicators/"
             "main/indicators.yaml")
UA = "adbust-threatscan/1 (+https://github.com/THVjQ/adbust)"

# Severity order when one indicator belongs to more than one family.
KIND_RANK = {"watchware": 0, "stalkerware": 1, "spyware": 2}

# STIX observable -> key in the compiled document.
FIELDS = {
    "app:id": "app",
    "app:cert.sha1": "cert1",
    "app:cert.sha256": "cert256",
    "file:hashes.sha256": "sha256",
    "file:hashes.'sha-256'": "sha256",
    "file:hashes.'SHA-256'": "sha256",
    "configuration-profile:id": "profile",
}
PATTERN_RE = re.compile(r"([\w-]+:[\w.'-]+)\s*=\s*'([^']*)'")


def parse_index(text):
    """The subset of YAML that indicators.yaml uses: a list of entries, each
    with a name and a github {owner, repo, branch, path} block."""
    out = []
    for block in re.split(r"\n\s*-\s*\n", "\n" + text):
        g = {}
        for key in ("name", "owner", "repo", "branch", "path", "type"):
            m = re.search(rf"(?m)^\s+{key}:\s*(.+?)\s*$", block)
            if m:
                g[key] = m.group(1).strip().strip("'\"")
        if g.get("type") != "github" or not all(
                g.get(k) for k in ("owner", "repo", "branch", "path")):
            continue
        out.append({
            "name": g.get("name") or g["path"],
            "url": "https://raw.githubusercontent.com/{owner}/{repo}/"
                   "{branch}/{path}".format(**g),
            "echap": g["owner"].lower() == "assoechap",
        })
    return out


def norm(field, value):
    value = value.strip()
    if field == "app":
        return value
    return value.lower() if field == "sha256" else value.upper()


def compile_stix(bundle, source, echap, doc):
    """Fold one STIX2 bundle into `doc`. Returns how many indicators were
    kept (matchable on a phone) and skipped (network/forensic only)."""
    objs = bundle.get("objects", [])
    malware = {o["id"]: o for o in objs if o.get("type") == "malware"}
    ind_to_mal = {}
    for o in objs:
        if o.get("type") == "relationship" and o.get("relationship_type") == \
                "indicates" and o.get("target_ref") in malware:
            ind_to_mal.setdefault(o["source_ref"], o["target_ref"])
    fam_index = {}

    def family(mal_id):
        m = malware.get(mal_id)
        name = (m or {}).get("name") or source
        if echap:
            desc = ((m or {}).get("description") or "").lower()
            kind = "watchware" if "watchware" in desc else "stalkerware"
        else:
            kind = "spyware"
        key = (name, kind, source)
        if key not in fam_index:
            fam_index[key] = len(doc["families"])
            doc["families"].append({"name": name, "kind": kind,
                                    "source": source})
        return fam_index[key]

    kept = skipped = 0
    for o in objs:
        if o.get("type") != "indicator":
            continue
        pairs = PATTERN_RE.findall(o.get("pattern") or "")
        hit = False
        for obs, value in pairs:
            field = FIELDS.get(obs)
            if not field or not value:
                continue
            hit = True
            fam = family(ind_to_mal.get(o["id"]))
            v = norm(field, value)
            cur = doc[field].get(v)
            if cur is None or KIND_RANK[doc["families"][fam]["kind"]] > \
                    KIND_RANK[doc["families"][cur]["kind"]]:
                doc[field][v] = fam
        if hit:
            kept += 1
        else:
            skipped += 1
    return kept, skipped


def fetch(url, timeout=60):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def build(fetcher=fetch):
    """Fetch every source and compile. Raises if the index itself or every
    source fails; a single failed source is recorded and skipped."""
    doc = {"schema": 1,
           "built": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
           "sources": [], "families": [],
           "app": {}, "cert1": {}, "cert256": {}, "sha256": {}, "profile": {}}
    index = parse_index(fetcher(INDEX_URL).decode("utf-8", "replace"))
    if not index:
        raise RuntimeError("indicators.yaml listed no sources")
    ok = 0
    for src in index:
        entry = {"name": src["name"], "url": src["url"]}
        try:
            bundle = json.loads(fetcher(src["url"]))
            kept, skipped = compile_stix(bundle, src["name"], src["echap"], doc)
            entry.update(ok=True, matchable=kept, forensic_only=skipped)
            ok += 1
        except Exception as e:  # one bad source must not sink the rest
            entry.update(ok=False, error=str(e)[:200])
        doc["sources"].append(entry)
    if not ok:
        raise RuntimeError("no indicator source could be fetched")
    return doc


def summary(doc):
    kinds = {}
    for f in doc["families"]:
        kinds[f["kind"]] = kinds.get(f["kind"], 0) + 1
    return {"built": doc["built"], "families": kinds,
            **{k: len(doc[k]) for k in
               ("app", "cert1", "cert256", "sha256", "profile")},
            "sources_ok": sum(1 for s in doc["sources"] if s.get("ok")),
            "sources": len(doc["sources"])}


if __name__ == "__main__":
    if sys.argv[1:2] == ["build"] and len(sys.argv) == 3:
        d = build()
        with open(sys.argv[2], "w") as f:
            json.dump(d, f, separators=(",", ":"))
        print(json.dumps(summary(d), indent=1))
    else:
        print(__doc__)
