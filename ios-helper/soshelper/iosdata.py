"""Reading an iPhone backup's databases into the page's plain shapes.

Every reader takes paths to SQLite files already extracted from the backup,
returns plain dicts/lists (see web/client/src/data/formats.js for the
shapes), and copes with missing tables or columns: the schemas drift between
iOS versions, so each query asks only for columns that exist.
"""

import re
import sqlite3
from datetime import datetime, timezone

APPLE_EPOCH = 978307200          # 2001-01-01T00:00:00Z in Unix seconds


def apple_ms(v):
    """Apple timestamps (seconds, or nanoseconds on newer iOS, since 2001)
    → Unix milliseconds."""
    try:
        v = float(v)
    except (TypeError, ValueError):
        return 0
    if v == 0:
        return 0
    if abs(v) > 1e11:            # nanoseconds
        v /= 1e9
    return int((v + APPLE_EPOCH) * 1000)


def _open(path):
    con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    return con


def _cols(con, table):
    try:
        return {r[1] for r in con.execute(f"PRAGMA table_info({table})")}
    except sqlite3.Error:
        return set()


def _pick(cols, *names):
    """SQL select list: each wanted column, or NULL AS it if missing."""
    return ", ".join(n if n in cols else f"NULL AS {n}" for n in names)


# ---------------------------------------------------------------- contacts

LABELS = {"mobile": "mobile", "iphone": "mobile", "home": "home", "work": "work",
          "main": "main", "homefax": "homefax", "workfax": "workfax",
          "pager": "pager", "other": "other", "school": "other"}


def _label(raw):
    s = re.sub(r"^_\$!<|>!\$_$", "", raw or "").lower().replace(" ", "")
    return LABELS.get(s, "other")


def _bday(v):
    if v in (None, ""):
        return ""
    try:
        ms = apple_ms(float(v))
    except ValueError:
        return ""
    d = datetime.fromtimestamp(ms / 1000, timezone.utc)
    # Contacts saved without a year use 1604 on iPhone.
    return f"--{d.month:02d}-{d.day:02d}" if d.year <= 1604 else d.strftime("%Y-%m-%d")


def read_contacts(addressbook, images=None):
    con = _open(addressbook)
    pc = _cols(con, "ABPerson")
    if not pc:
        return []
    people = {}
    for r in con.execute(f"SELECT ROWID, {_pick(pc, 'First', 'Last', 'Middle', 'Prefix', 'Suffix', 'Organization', 'JobTitle', 'Note', 'Birthday', 'Nickname')} FROM ABPerson"):
        n = {"given": r["First"] or "", "family": r["Last"] or "",
             "middle": r["Middle"] or "", "prefix": r["Prefix"] or "",
             "suffix": r["Suffix"] or ""}
        fn = " ".join(x for x in (n["prefix"], n["given"], n["middle"],
                                  n["family"], n["suffix"]) if x).strip()
        people[r["ROWID"]] = {
            "fn": fn or (r["Organization"] or "") or (r["Nickname"] or ""),
            "n": n, "org": r["Organization"] or "", "title": r["JobTitle"] or "",
            "tel": [], "email": [], "adr": [], "url": [],
            "bday": _bday(r["Birthday"]), "note": r["Note"] or "", "photo": None,
        }
    labels = {}
    if _cols(con, "ABMultiValueLabel"):
        labels = {r[0]: r[1] for r in con.execute("SELECT ROWID, value FROM ABMultiValueLabel")}
    keys = {}
    if _cols(con, "ABMultiValueEntryKey"):
        keys = {r[0]: r[1] for r in con.execute("SELECT ROWID, value FROM ABMultiValueEntryKey")}
    entries = {}
    if _cols(con, "ABMultiValueEntry"):
        for r in con.execute("SELECT parent_id, key, value FROM ABMultiValueEntry"):
            entries.setdefault(r[0], {})[keys.get(r[1], "")] = r[2] or ""
    mv = _cols(con, "ABMultiValue")
    if mv:
        for r in con.execute(f"SELECT {_pick(mv, 'UID', 'record_id', 'property', 'label', 'value')} FROM ABMultiValue"):
            p = people.get(r["record_id"])
            if not p:
                continue
            lab = _label(labels.get(r["label"], ""))
            prop, val = r["property"], r["value"]
            if prop == 3 and val:
                p["tel"].append({"type": lab, "value": str(val)})
            elif prop == 4 and val:
                p["email"].append({"type": lab if lab != "mobile" else "other",
                                   "value": str(val)})
            elif prop == 22 and val:
                p["url"].append(str(val))
            elif prop == 5:
                e = entries.get(r["UID"], {})
                a = {"type": lab if lab in ("home", "work") else "other",
                     "street": e.get("Street", ""), "city": e.get("City", ""),
                     "region": e.get("State", ""), "code": e.get("ZIP", ""),
                     "country": e.get("Country", "")}
                if any(a[k] for k in ("street", "city", "region", "code", "country")):
                    p["adr"].append(a)
    con.close()
    if images:
        _contact_photos(images, people)
    out = [p for p in people.values() if p["fn"] or p["tel"] or p["email"]]
    for p in out:
        if not p["fn"]:
            p["fn"] = (p["tel"] or p["email"])[0]["value"]
    return out


def _contact_photos(images, people):
    import base64
    try:
        con = _open(images)
    except sqlite3.Error:
        return
    try:
        for table in ("ABThumbnailImage", "ABFullSizeImage"):
            if not _cols(con, table):
                continue
            for r in con.execute(f"SELECT record_id, data FROM {table}"):
                p = people.get(r[0])
                data = r[1]
                if p is None or not data or p["photo"]:
                    continue
                if data[:3] == b"\xff\xd8\xff" and len(data) < 512 * 1024:
                    p["photo"] = {"type": "JPEG", "b64": base64.b64encode(data).decode()}
    except sqlite3.Error:
        pass
    finally:
        con.close()


# ---------------------------------------------------------------- messages

def attributed_text(blob):
    """Message text from an NSAttributedString typedstream (iOS 16+ often
    leaves `text` empty and keeps it only here)."""
    if not blob:
        return ""
    b = bytes(blob)
    i = b.find(b"NSString")
    if i < 0:
        return ""
    i = b.find(b"\x2b", i)            # '+' marks the start of the string
    if i < 0 or i + 2 > len(b):
        return ""
    n = b[i + 1]
    j = i + 2
    if n == 0x81:                     # 2-byte little-endian length
        n = int.from_bytes(b[j:j + 2], "little")
        j += 2
    elif n == 0x82:                   # 4-byte
        n = int.from_bytes(b[j:j + 4], "little")
        j += 4
    return b[j:j + n].decode("utf-8", "replace")


def read_messages(smsdb):
    """→ (messages, attachments) where attachments maps an id to the backup
    path of the file ("Library/SMS/Attachments/…" in MediaDomain)."""
    con = _open(smsdb)
    mc = _cols(con, "message")
    if not mc:
        return [], {}
    handles = {r[0]: r[1] for r in con.execute("SELECT ROWID, id FROM handle")} \
        if _cols(con, "handle") else {}
    chats, members = {}, {}
    cc = _cols(con, "chat")
    if cc:
        for r in con.execute(f"SELECT ROWID, {_pick(cc, 'chat_identifier', 'display_name', 'style')} FROM chat"):
            chats[r["ROWID"]] = r
    if _cols(con, "chat_handle_join"):
        for r in con.execute("SELECT chat_id, handle_id FROM chat_handle_join"):
            members.setdefault(r[0], []).append(handles.get(r[1], ""))
    chat_of = {}
    if _cols(con, "chat_message_join"):
        for r in con.execute("SELECT chat_id, message_id FROM chat_message_join"):
            chat_of[r[1]] = r[0]
    att_of, atts = {}, {}
    ac = _cols(con, "attachment")
    if ac and _cols(con, "message_attachment_join"):
        rows = {r["ROWID"]: r for r in con.execute(
            f"SELECT ROWID, {_pick(ac, 'filename', 'mime_type', 'transfer_name')} FROM attachment")}
        for r in con.execute("SELECT message_id, attachment_id FROM message_attachment_join"):
            a = rows.get(r[1])
            if not a or not a["filename"]:
                continue
            rel = re.sub(r"^(~|/var/mobile)/", "", a["filename"])
            if not rel.startswith("Library/SMS/Attachments/"):
                continue
            aid = f"a{r[1]}"
            atts[aid] = rel
            att_of.setdefault(r[0], []).append({
                "id": aid, "name": a["transfer_name"] or rel.rsplit("/", 1)[-1],
                "mime": a["mime_type"] or ""})
    out = []
    q = (f"SELECT ROWID, {_pick(mc, 'text', 'attributedBody', 'handle_id', 'date', 'is_from_me', 'is_read', 'service', 'associated_message_type', 'item_type')} "
         "FROM message ORDER BY date")
    for r in con.execute(q):
        if (r["associated_message_type"] or 0) != 0 or (r["item_type"] or 0) != 0:
            continue                  # tapbacks, "renamed the group", …
        text = r["text"] or attributed_text(r["attributedBody"])
        text = text.replace("￼", "").strip()   # attachment placeholder
        att = att_of.get(r["ROWID"], [])
        if not text and not att:
            continue
        chat = chats.get(chat_of.get(r["ROWID"]))
        group = bool(chat and chat["style"] == 43)
        addr = handles.get(r["handle_id"], "")
        thread = f"c{chat['ROWID']}" if chat else (addr or "unknown")
        out.append({
            "thread": thread,
            "address": addr if (addr or not chat) else (chat["chat_identifier"] or ""),
            "name": (chat["display_name"] or "") if group else "",
            "date": apple_ms(r["date"]), "out": bool(r["is_from_me"]),
            "text": text, "read": bool(r["is_read"]) or bool(r["is_from_me"]),
            "group": group,
            "members": [m for m in members.get(chat["ROWID"], []) if m] if group else [],
            "service": r["service"] or "",
            "attachments": att,
        })
    con.close()
    # 1-to-1 chats: the address is the other person even on messages we sent.
    for m in out:
        if not m["group"] and not m["address"] and m["thread"].startswith("c"):
            peers = members.get(int(m["thread"][1:]), [])
            m["address"] = peers[0] if peers else ""
    return out, atts


# ---------------------------------------------------------------- calls

def read_calls(callhistory):
    con = _open(callhistory)
    cc = _cols(con, "ZCALLRECORD")
    if not cc:
        return []
    out = []
    for r in con.execute(f"SELECT {_pick(cc, 'ZADDRESS', 'ZDATE', 'ZDURATION', 'ZORIGINATED', 'ZANSWERED', 'ZCALLTYPE', 'ZNAME')} FROM ZCALLRECORD"):
        addr = r["ZADDRESS"]
        if isinstance(addr, bytes):
            addr = addr.decode("utf-8", "replace")
        if r["ZORIGINATED"]:
            t = "out"
        elif r["ZANSWERED"]:
            t = "in"
        else:
            t = "missed"
        out.append({"number": (addr or "").strip(), "name": r["ZNAME"] or "",
                    "date": apple_ms(r["ZDATE"]), "duration": float(r["ZDURATION"] or 0),
                    "type": t,
                    "facetime": (r["ZCALLTYPE"] or 1) in (8, 16)})
    con.close()
    return out


# ---------------------------------------------------------------- calendar

FREQ = {1: "DAILY", 2: "WEEKLY", 3: "MONTHLY", 4: "YEARLY"}


def read_calendar(caldb):
    """→ {events, synced}: events from every calendar except birthdays and
    subscriptions; each says which store it is in ("iCloud", "On my iPhone", …)."""
    con = _open(caldb)
    ic = _cols(con, "CalendarItem")
    if not ic:
        return {"events": [], "synced": []}
    stores = {}
    if _cols(con, "Store"):
        sc = _cols(con, "Store")
        for r in con.execute(f"SELECT ROWID, {_pick(sc, 'name', 'type')} FROM Store"):
            stores[r["ROWID"]] = (r["name"] or "", r["type"])
    cals = {}
    if _cols(con, "Calendar"):
        cc = _cols(con, "Calendar")
        for r in con.execute(f"SELECT ROWID, {_pick(cc, 'title', 'store_id')} FROM Calendar"):
            cals[r["ROWID"]] = (r["title"] or "", r["store_id"])
    locs = {}
    if _cols(con, "Location"):
        locs = {r[0]: r[1] for r in con.execute("SELECT ROWID, title FROM Location")}
    rec = {}
    rc = _cols(con, "Recurrence")
    if rc:
        for r in con.execute(f"SELECT {_pick(rc, 'owner_id', 'frequency', 'interval', 'end_date', 'count')} FROM Recurrence"):
            f = FREQ.get(r["frequency"])
            if not f:
                continue
            rule = f"FREQ={f}"
            if (r["interval"] or 1) > 1:
                rule += f";INTERVAL={int(r['interval'])}"
            if r["count"]:
                rule += f";COUNT={int(r['count'])}"
            elif r["end_date"]:
                end = datetime.fromtimestamp(apple_ms(r["end_date"]) / 1000, timezone.utc)
                rule += f";UNTIL={end.strftime('%Y%m%dT%H%M%SZ')}"
            rec[r["owner_id"]] = rule
    events, synced = [], set()
    q = f"SELECT ROWID, {_pick(ic, 'summary', 'location_id', 'description', 'start_date', 'end_date', 'all_day', 'calendar_id', 'UUID')} FROM CalendarItem"
    for r in con.execute(q):
        if r["start_date"] is None:
            continue
        cal_title, store_id = cals.get(r["calendar_id"], ("", None))
        store_name, store_type = stores.get(store_id, ("", 0))
        if store_type in (4, 5):      # subscribed calendars, birthdays
            continue
        where = "On my iPhone" if not store_type else (store_name or "iCloud")
        if store_type:
            synced.add(where)
        events.append({
            "uid": r["UUID"] or f"ios-{r['ROWID']}",
            "title": r["summary"] or "", "start": apple_ms(r["start_date"]),
            "end": apple_ms(r["end_date"]), "allDay": bool(r["all_day"]),
            "location": locs.get(r["location_id"], "") or "",
            "notes": r["description"] or "", "rrule": rec.get(r["ROWID"], ""),
            "calendar": cal_title, "store": where,
        })
    con.close()
    return {"events": events, "synced": sorted(synced)}
