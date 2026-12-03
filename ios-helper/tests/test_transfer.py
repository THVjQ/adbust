"""Data transfer: the backup readers on synthetic iOS databases, and the
export / clone jobs end to end over HTTP with fake iPhones.

    python -m unittest discover -s ios-helper/tests -v
"""

import json
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from soshelper import device, iosdata, server, transfer  # noqa: E402

OLD = "00008110-000000000000000A"
NEW = "00008120-000000000000000B"
ORIGIN = "https://adb.thvjq.com.au"
EPOCH = 978307200


def a_secs(unix):           # Unix seconds -> Apple seconds
    return unix - EPOCH


# ------------------------------------------------------------ synthetic dbs

def make_addressbook(path):
    con = sqlite3.connect(path)
    con.executescript("""
    CREATE TABLE ABPerson (ROWID INTEGER PRIMARY KEY, First TEXT, Last TEXT, Middle TEXT,
      Organization TEXT, JobTitle TEXT, Note TEXT, Birthday TEXT);
    CREATE TABLE ABMultiValue (UID INTEGER PRIMARY KEY, record_id INTEGER, property INTEGER,
      identifier INTEGER, label INTEGER, value TEXT);
    CREATE TABLE ABMultiValueLabel (ROWID INTEGER PRIMARY KEY, value TEXT);
    CREATE TABLE ABMultiValueEntry (parent_id INTEGER, key INTEGER, value TEXT);
    CREATE TABLE ABMultiValueEntryKey (ROWID INTEGER PRIMARY KEY, value TEXT);
    INSERT INTO ABMultiValueLabel VALUES (1,'_$!<Mobile>!$_'),(2,'_$!<Home>!$_'),(3,'iPhone'),(4,'_$!<Work>!$_');
    INSERT INTO ABMultiValueEntryKey VALUES (1,'Street'),(2,'City'),(3,'State'),(4,'ZIP'),(5,'Country');
    """)
    # Jo: birthday 1990-05-17; Café Co: no person name; Anon: nothing useful -> dropped
    bday = a_secs(642902400)       # 1990-05-17T00:00:00Z
    con.execute("INSERT INTO ABPerson VALUES (1,'Jo','Bloggs',NULL,NULL,NULL,'likes; commas, and\nlines',?)", (str(bday),))
    con.execute("INSERT INTO ABPerson VALUES (2,NULL,NULL,NULL,'Café Co','Owner',NULL,NULL)")
    con.execute("INSERT INTO ABPerson VALUES (3,NULL,NULL,NULL,NULL,NULL,NULL,NULL)")
    con.execute("INSERT INTO ABMultiValue VALUES (10,1,3,0,3,'+61 400 111 222')")
    con.execute("INSERT INTO ABMultiValue VALUES (11,1,4,0,2,'jo@example.com')")
    con.execute("INSERT INTO ABMultiValue VALUES (12,1,5,0,2,NULL)")
    con.execute("INSERT INTO ABMultiValueEntry VALUES (12,1,'1 Main St'),(12,2,'Coffs Harbour'),(12,3,'NSW'),(12,4,'2450'),(12,5,'Australia')")
    con.execute("INSERT INTO ABMultiValue VALUES (13,2,3,0,4,'02 6600 0000')")
    con.commit()
    con.close()


def make_smsdb(path):
    con = sqlite3.connect(path)
    con.executescript("""
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, chat_identifier TEXT, display_name TEXT, style INTEGER);
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, text TEXT, attributedBody BLOB, handle_id INTEGER,
      date INTEGER, is_from_me INTEGER, is_read INTEGER, service TEXT,
      associated_message_type INTEGER, item_type INTEGER, cache_has_attachments INTEGER);
    CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY, filename TEXT, mime_type TEXT, transfer_name TEXT);
    CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
    INSERT INTO handle VALUES (1,'+61400111222'),(2,'+61400333444');
    INSERT INTO chat VALUES (1,'+61400111222','',45),(2,'chat123','Footy mums',43);
    INSERT INTO chat_handle_join VALUES (1,1),(2,1),(2,2);
    """)
    ns = lambda unix: (unix - EPOCH) * 10 ** 9
    # iOS 16+ style: empty text, body only in attributedBody
    body = "Hi from the attributed body"
    blob = b"\x04\x0bstreamtyped\x81\xe8\x03\x84\x01@\x84\x84\x84\x12NSAttributedString\x00\x84\x84\x08NSObject\x00\x85\x92\x84\x84\x84\x08NSString\x01\x94\x84\x01+" + bytes([len(body)]) + body.encode() + b"\x86\x84"
    rows = [
        (1, "Hello Jo", None, 1, ns(1700000000), 0, 1, "SMS", 0, 0),
        (2, None, blob, 0, ns(1700000100), 1, 1, "iMessage", 0, 0),
        (3, "Loved “Hello Jo”", None, 1, ns(1700000200), 0, 1, "iMessage", 2000, 0),  # tapback
        (4, "Training at 5", None, 2, ns(1700000300), 0, 1, "iMessage", 0, 0),
        (5, "￼", None, 1, ns(1700000400), 0, 0, "iMessage", 0, 0),
    ]
    con.executemany("INSERT INTO message VALUES (?,?,?,?,?,?,?,?,?,?,1)", rows)
    con.executemany("INSERT INTO chat_message_join VALUES (?,?)", [(1, 1), (1, 2), (1, 3), (2, 4), (1, 5)])
    con.execute("INSERT INTO attachment VALUES (1,'~/Library/SMS/Attachments/ab/01/X/IMG_1.jpeg','image/jpeg','IMG_1.jpeg')")
    con.execute("INSERT INTO message_attachment_join VALUES (5,1)")
    con.commit()
    con.close()


def make_calls(path):
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE ZCALLRECORD (Z_PK INTEGER PRIMARY KEY, ZADDRESS BLOB, ZDATE REAL, "
                "ZDURATION REAL, ZORIGINATED INTEGER, ZANSWERED INTEGER, ZCALLTYPE INTEGER, ZNAME TEXT)")
    con.execute("INSERT INTO ZCALLRECORD VALUES (1, ?, ?, 63.5, 1, 1, 1, NULL)", (b"+61400111222", a_secs(1700000000)))
    con.execute("INSERT INTO ZCALLRECORD VALUES (2, '0266000000', ?, 0, 0, 0, 1, NULL)", (a_secs(1700001000),))
    con.execute("INSERT INTO ZCALLRECORD VALUES (3, 'x@icloud.com', ?, 30, 0, 1, 8, NULL)", (a_secs(1700002000),))
    con.commit()
    con.close()


def make_calendar(path):
    con = sqlite3.connect(path)
    con.executescript("""
    CREATE TABLE Store (ROWID INTEGER PRIMARY KEY, name TEXT, type INTEGER);
    CREATE TABLE Calendar (ROWID INTEGER PRIMARY KEY, title TEXT, store_id INTEGER);
    CREATE TABLE Location (ROWID INTEGER PRIMARY KEY, title TEXT);
    CREATE TABLE Recurrence (owner_id INTEGER, frequency INTEGER, interval INTEGER, end_date REAL, count INTEGER);
    CREATE TABLE CalendarItem (ROWID INTEGER PRIMARY KEY, summary TEXT, location_id INTEGER, description TEXT,
      start_date REAL, end_date REAL, all_day INTEGER, calendar_id INTEGER, UUID TEXT);
    INSERT INTO Store VALUES (1,'Default',0),(2,'iCloud',2),(3,'Birthdays',5);
    INSERT INTO Calendar VALUES (1,'Home',1),(2,'Work',2),(3,'Birthdays',3);
    INSERT INTO Location VALUES (1,'Dentist, Coffs');
    """)
    con.execute("INSERT INTO CalendarItem VALUES (1,'Dentist',1,'Bring card',?,?,0,1,'U1')",
                (a_secs(1700000000), a_secs(1700003600)))
    con.execute("INSERT INTO CalendarItem VALUES (2,'Standup',NULL,NULL,?,?,0,2,'U2')",
                (a_secs(1700100000), a_secs(1700100900)))
    con.execute("INSERT INTO CalendarItem VALUES (3,'Jo birthday',NULL,NULL,?,?,1,3,'U3')",
                (a_secs(1700200000), a_secs(1700286400)))
    con.execute("INSERT INTO Recurrence VALUES (2,2,2,NULL,10)")
    con.commit()
    con.close()


class Readers(unittest.TestCase):
    def setUp(self):
        self.d = Path(tempfile.mkdtemp())

    def test_contacts(self):
        make_addressbook(self.d / "ab.db")
        c = iosdata.read_contacts(self.d / "ab.db")
        self.assertEqual(len(c), 2)
        jo = next(x for x in c if x["fn"] == "Jo Bloggs")
        self.assertEqual(jo["tel"], [{"type": "mobile", "value": "+61 400 111 222"}])
        self.assertEqual(jo["email"][0]["type"], "home")
        self.assertEqual(jo["adr"][0]["city"], "Coffs Harbour")
        self.assertEqual(jo["bday"], "1990-05-17")
        self.assertIn("commas,", jo["note"])
        cafe = next(x for x in c if x["org"] == "Café Co")
        self.assertEqual(cafe["fn"], "Café Co")
        self.assertEqual(cafe["tel"][0]["type"], "work")

    def test_messages(self):
        make_smsdb(self.d / "sms.db")
        msgs, atts = iosdata.read_messages(self.d / "sms.db")
        texts = [m["text"] for m in msgs]
        self.assertIn("Hi from the attributed body", texts)
        self.assertNotIn("Loved “Hello Jo”", texts)        # tapback dropped
        sent = next(m for m in msgs if m["out"])
        self.assertEqual(sent["address"], "+61400111222")  # the other person
        grp = next(m for m in msgs if m["group"])
        self.assertEqual(grp["name"], "Footy mums")
        self.assertEqual(set(grp["members"]), {"+61400111222", "+61400333444"})
        att = next(m for m in msgs if m["attachments"])
        self.assertEqual(att["text"], "")
        self.assertEqual(atts[att["attachments"][0]["id"]],
                         "Library/SMS/Attachments/ab/01/X/IMG_1.jpeg")
        self.assertEqual(msgs[0]["date"], 1700000000 * 1000)

    def test_calls(self):
        make_calls(self.d / "c.db")
        c = iosdata.read_calls(self.d / "c.db")
        self.assertEqual([x["type"] for x in c], ["out", "missed", "in"])
        self.assertEqual(c[0]["number"], "+61400111222")
        self.assertTrue(c[2]["facetime"])

    def test_calendar(self):
        make_calendar(self.d / "cal.db")
        r = iosdata.read_calendar(self.d / "cal.db")
        titles = {e["title"]: e for e in r["events"]}
        self.assertNotIn("Jo birthday", titles)            # birthdays calendar skipped
        self.assertEqual(titles["Dentist"]["location"], "Dentist, Coffs")
        self.assertEqual(titles["Dentist"]["store"], "On my iPhone")
        self.assertEqual(titles["Standup"]["rrule"], "FREQ=WEEKLY;INTERVAL=2;COUNT=10")
        self.assertEqual(r["synced"], ["iCloud"])

    def test_missing_tables_are_empty(self):
        sqlite3.connect(self.d / "e.db").close()
        self.assertEqual(iosdata.read_contacts(self.d / "e.db"), [])
        self.assertEqual(iosdata.read_messages(self.d / "e.db"), ([], {}))
        self.assertEqual(iosdata.read_calls(self.d / "e.db"), [])


# ------------------------------------------------------------ fake iPhones

PHOTOS = ["DCIM/100APPLE/IMG_0001.HEIC", "DCIM/100APPLE/IMG_0002.MOV",
          "DCIM/100APPLE/IMG_0002.AAE", "DCIM/101APPLE/IMG_0003.JPG"]


class FakeTools:
    def __init__(self, phones):
        self.phones = phones          # udid -> state dict
        self.calls = []
        self.env = {}

    def kill(self):
        pass

    def run(self, tool, args, timeout=60, on_line=None):
        self.calls.append(list(args))
        a = list(args)
        udid = a[a.index("--udid") + 1] if "--udid" in a else None
        if udid:
            i = a.index("--udid")
            del a[i:i + 2]
        p = self.phones.get(udid) if udid else None
        if a[:2] == ["usbmux", "list"]:
            return 0, json.dumps([{"UniqueDeviceID": u, "DeviceName": s["name"],
                                   "ProductType": "iPhone15,2", "ProductVersion": s["ios"]}
                                  for u, s in self.phones.items()]), ""
        if p is None:
            return 1, "", "NoDeviceConnectedError"
        if a[:2] == ["lockdown", "info"]:
            if p.get("rebooting", 0) > 0:
                p["rebooting"] -= 1
                return 1, "", "PasswordRequiredError"
            return 0, json.dumps({"DeviceName": p["name"], "ProductType": "iPhone15,2",
                                  "ProductVersion": p["ios"]}), ""
        if a[:2] == ["apps", "list"]:
            return 0, json.dumps({"net.whatsapp.WhatsApp": {"ApplicationType": "User",
                                  "CFBundleDisplayName": "WhatsApp",
                                  "CFBundleShortVersionString": "24.1"},
                                  "com.apple.mobilesafari": {"ApplicationType": "System"}}), ""
        if a[:2] == ["afc", "ls"]:
            return 0, "\n".join(PHOTOS + ["DCIM/100APPLE"]) + "\n", ""
        if a[:2] == ["afc", "pull"]:
            dest = Path(a[-1])
            for rel in PHOTOS:
                f = dest / rel
                f.parent.mkdir(parents=True, exist_ok=True)
                if rel.endswith(".HEIC"):
                    try:
                        import pillow_heif
                        from PIL import Image
                        pillow_heif.register_heif_opener()
                        Image.new("RGB", (32, 24), (0, 90, 200)).save(f)
                    except ImportError:
                        f.write_bytes(b"heic")
                else:
                    f.write_bytes(b"x" * 100)
            return 0, "", ""
        if a[:2] == ["backup2", "encryption"]:
            rest = [x for x in a[2:] if x != "--backup-directory" and not x.startswith("/")]
            if not rest:
                return 0, "on\n" if p.get("encrypted") else "off\n", ""
            if rest[0] == "on":
                p["encrypted"], p["pw"] = True, rest[1]
            else:
                if rest[1] != p.get("pw"):
                    return 1, "", "wrong password"
                p["encrypted"] = False
            return 0, "", ""
        if a[:2] == ["backup2", "backup"]:
            d = Path(a[-1]) / udid
            d.mkdir(parents=True)
            p["backed_up_with"] = p.get("pw")
            if on_line:
                for pct in (20, 60, 100):
                    on_line(f"{pct}%")
            return 0, "", ""
        if a[:2] == ["backup2", "restore"]:
            if p.get("findmy"):
                return 1, "", "ERROR: Find My iPhone is enabled"
            src = a[a.index("--source") + 1]
            p["restored_from"] = src
            p["restore_pw"] = a[a.index("--password") + 1] if "--password" in a else ""
            # The new phone now carries the old one's encryption setting.
            p["encrypted"], p["pw"] = True, p["restore_pw"]
            p["rebooting"] = 2
            return 0, "", ""
        return 1, "", f"unexpected {a}"


class FakeReader:
    """Stands in for pyiosbackup: serves synthetic databases."""

    def __init__(self, files):
        self.files = files

    def __call__(self, path, password):
        self.password = password
        return self

    def extract(self, domain, rel, dest):
        src = self.files.get((domain, rel))
        if src is None:
            return False
        Path(dest).parent.mkdir(parents=True, exist_ok=True)
        Path(dest).write_bytes(Path(src).read_bytes())
        return True


def make_helper(phones, reader=None):
    tools = FakeTools(phones)
    root = Path(tempfile.mkdtemp())
    h = server.Helper(root, device_factory=lambda t=None: device.Device(tools))
    h.min_free_gb = 0
    h.poll_s = 0.01
    if reader:
        h.data.reader_factory = reader
    h.tools = tools
    return h


def wait(job, until=("done", "error", "cancelled", "needs_password")):
    for _ in range(500):
        if job.state in until:
            return job
        time.sleep(0.01)
    raise AssertionError(f"job stuck in {job.state}: {job.stage}")


class Jobs(unittest.TestCase):
    def dbs(self):
        d = Path(tempfile.mkdtemp())
        make_addressbook(d / "AddressBook.sqlitedb")
        make_smsdb(d / "sms.db")
        make_calls(d / "CallHistory.storedata")
        make_calendar(d / "Calendar.sqlitedb")
        (d / "IMG_1.jpeg").write_bytes(b"\xff\xd8\xffjpeg")
        return FakeReader({
            ("HomeDomain", "Library/AddressBook/AddressBook.sqlitedb"): d / "AddressBook.sqlitedb",
            ("HomeDomain", "Library/SMS/sms.db"): d / "sms.db",
            ("HomeDomain", "Library/CallHistoryDB/CallHistory.storedata"): d / "CallHistory.storedata",
            ("HomeDomain", "Library/Calendar/Calendar.sqlitedb"): d / "Calendar.sqlitedb",
            ("MediaDomain", "Library/SMS/Attachments/ab/01/X/IMG_1.jpeg"): d / "IMG_1.jpeg",
        })

    def test_export_everything(self):
        phones = {OLD: {"name": "Old iPhone", "ios": "17.5"}}
        reader = self.dbs()
        h = make_helper(phones, reader)
        j = wait(h.data.start_export({"udid": OLD, "what": ["photos", "contacts", "messages",
                                                          "calls", "calendar", "apps"]}))
        self.assertEqual(j.state, "done", j.message)
        r = j.result
        self.assertEqual([p["rel"] for p in r["photos"]],
                         ["DCIM/100APPLE/IMG_0001.HEIC", "DCIM/100APPLE/IMG_0002.MOV",
                          "DCIM/101APPLE/IMG_0003.JPG"])      # .AAE edit files skipped
        self.assertTrue(r["photos"][0]["heic"])
        self.assertEqual(len(r["contacts"]), 2)
        self.assertEqual(len(r["calls"]), 3)
        self.assertEqual([a["label"] for a in r["apps"]], ["WhatsApp"])
        att = next(m for m in r["messages"] if m["attachments"])["attachments"][0]
        self.assertEqual(Path(h.data.file(j.id, att["i"])).read_bytes(), b"\xff\xd8\xffjpeg")
        # The random backup password was used, then encryption went back off.
        self.assertTrue(reader.password)
        self.assertFalse(phones[OLD]["encrypted"])
        # Backup deleted straight away; the export stays until "done".
        work = h.data.exports[j.id]["dir"]
        self.assertFalse((work / "backup").exists())
        self.assertTrue(h.data.done(j.id))
        self.assertFalse(work.exists())

    def test_existing_backup_password_is_asked_for(self):
        phones = {OLD: {"name": "Old", "ios": "17.5", "encrypted": True, "pw": "hunter2"}}
        reader = self.dbs()
        h = make_helper(phones, reader)
        j = wait(h.data.start_export({"udid": OLD, "what": ["contacts"]}))
        self.assertEqual(j.state, "needs_password")
        j = wait(h.data.start_export({"udid": OLD, "what": ["contacts"], "password": "hunter2"}))
        self.assertEqual(j.state, "done", j.message)
        self.assertEqual(reader.password, "hunter2")
        self.assertTrue(phones[OLD]["encrypted"])          # the customer's own: left on

    def test_photos_only_needs_no_backup(self):
        phones = {OLD: {"name": "Old", "ios": "17.5"}}
        h = make_helper(phones)
        j = wait(h.data.start_export({"udid": OLD, "what": ["photos"]}))
        self.assertEqual(j.state, "done", j.message)
        self.assertFalse(any(c[:2] == ["backup2", "backup"] for c in h.tools.calls))

    def test_clone(self):
        phones = {OLD: {"name": "Old", "ios": "17.5"}, NEW: {"name": "New", "ios": "18.1"}}
        h = make_helper(phones)
        j = wait(h.data.start_clone({"from": OLD, "to": NEW}))
        self.assertEqual(j.state, "done", j.message)
        self.assertEqual(phones[NEW]["restored_from"], OLD)
        self.assertTrue(phones[NEW]["restore_pw"])
        # Encryption we switched on is off again on both phones.
        self.assertFalse(phones[OLD]["encrypted"])
        self.assertFalse(phones[NEW]["encrypted"])
        self.assertEqual(j.message, "")

    def test_clone_refuses_older_ios_and_find_my(self):
        phones = {OLD: {"name": "Old", "ios": "18.1"}, NEW: {"name": "New", "ios": "17.0"}}
        j = wait(make_helper(phones).data.start_clone({"from": OLD, "to": NEW}))
        self.assertEqual(j.state, "error")
        self.assertIn("Update the new iPhone", j.message)
        phones = {OLD: {"name": "Old", "ios": "17.0"}, NEW: {"name": "New", "ios": "18.1",
                                                            "findmy": True}}
        j = wait(make_helper(phones).data.start_clone({"from": OLD, "to": NEW}))
        self.assertEqual(j.state, "error")
        self.assertIn("Find My", j.message)
        self.assertFalse(phones[OLD]["encrypted"])          # put back even on failure

    def test_same_phone_twice_refused(self):
        h = make_helper({OLD: {"name": "Old", "ios": "17.5"}})
        with self.assertRaises(device.DeviceError):
            h.data.start_clone({"from": OLD, "to": OLD})


class Http(unittest.TestCase):
    def setUp(self):
        phones = {OLD: {"name": "Old iPhone", "ios": "17.5"},
                  NEW: {"name": "New iPhone", "ios": "18.1"}}
        self.h = make_helper(phones)
        server.Handler.helper = self.h
        self.srv = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.srv.server_address[1]}"

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()

    def req(self, path, body=None, token=True):
        r = urllib.request.Request(self.base + path, method="POST" if body is not None else "GET",
                                   data=json.dumps(body).encode() if body is not None else None,
                                   headers={"Origin": ORIGIN, "Content-Type": "application/json"})
        if token:
            r.add_header("X-Helper-Token", self.h.config.token)
        with urllib.request.urlopen(r, timeout=10) as res:
            return res.status, dict(res.headers), res.read()

    def test_devices_export_file_done(self):
        _, _, b = self.req("/ios/devices")
        devs = json.loads(b)["devices"]
        self.assertEqual({d["name"] for d in devs}, {"Old iPhone", "New iPhone"})
        self.assertTrue(all(d["state"] == "ready" for d in devs))
        _, _, b = self.req("/data/export", {"udid": OLD, "what": ["photos"]})
        jid = json.loads(b)["job"]
        wait(self.h.jobs[jid])
        photos = self.h.jobs[jid].result["photos"]
        heic = next(p for p in photos if p["heic"])
        _, hdr, data = self.req(f"/data/job/{jid}/file/{heic['i']}?jpg=1")
        try:
            import pillow_heif  # noqa: F401
            self.assertEqual(data[:3], b"\xff\xd8\xff")
            self.assertEqual(hdr["X-File-Name"], "IMG_0001.jpg")
        except ImportError:
            pass
        try:
            import pillow_heif  # noqa: F401
            _, hdr, data = self.req(f"/data/job/{jid}/file/{heic['i']}?thumb=1")
            self.assertEqual(data[:3], b"\xff\xd8\xff")
            from PIL import Image
            import io
            self.assertLessEqual(max(Image.open(io.BytesIO(data)).size), 240)
        except ImportError:
            pass
        jpg = next(p for p in photos if p["rel"].endswith(".JPG"))
        st, _, data = self.req(f"/data/job/{jid}/file/{jpg['i']}?thumb=1")   # not a real picture
        self.assertEqual((st, data), (204, b""))
        _, _, data = self.req(f"/data/job/{jid}/file/{jpg['i']}")
        self.assertEqual(data, b"x" * 100)
        with self.assertRaises(urllib.error.HTTPError) as e:
            self.req(f"/data/job/{jid}/file/{jpg['i']}", token=False)
        self.assertEqual(e.exception.code, 401)
        self.req(f"/data/job/{jid}/done", {})
        with self.assertRaises(urllib.error.HTTPError) as e:
            self.req(f"/data/job/{jid}/file/{jpg['i']}")
        self.assertEqual(e.exception.code, 404)

    def test_export_expires(self):
        _, _, b = self.req("/data/export", {"udid": OLD, "what": ["photos"]})
        jid = json.loads(b)["job"]
        wait(self.h.jobs[jid])
        self.h.data.sweep(time.time() + transfer.EXPORT_TTL + 1)
        self.assertIsNone(self.h.data.file(jid, 0))


if __name__ == "__main__":
    unittest.main()
