"""Talking to the iPhone, through the pymobiledevice3 and mvt-ios command lines.

The command lines are used rather than pymobiledevice3's Python API on
purpose: the API went async and changes between releases, the CLI's JSON
output has stayed put. Every call is a subprocess with a timeout, so a hung
device can never wedge the helper.

In a PyInstaller build there are no separate executables, so the helper
re-runs itself with `--run <tool> ...` (see __main__.py), which calls the
tool's own main() inside the bundled interpreter.
"""

import json
import os
import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent


def tool_cmd(tool):
    """argv prefix that runs `tool` (pymobiledevice3 or mvt-ios)."""
    if getattr(sys, "frozen", False):
        return [sys.executable, "--run", tool]
    return [sys.executable, str(HERE / "sos_ios_helper.py"), "--run", tool]


class DeviceError(Exception):
    """A device problem the page can explain. `code` is one of:
    none, locked, trust, denied, busy, tool, timeout, error."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


# Exception names pymobiledevice3 prints on stderr -> what the tech should do.
ERRORS = [
    ("PasswordRequiredError", "locked", "Unlock the iPhone (enter its passcode)."),
    ("PairingDialogResponsePendingError", "trust",
     "Unlock the iPhone and tap Trust, then enter the passcode."),
    ("UserDeniedPairingError", "denied",
     "Trust was declined on the iPhone. Unplug it, plug it back in and tap Trust."),
    ("NotPairedError", "trust", "Unlock the iPhone and tap Trust."),
    ("InvalidHostIDError", "trust",
     "This computer's trust was removed. Unlock the iPhone and tap Trust."),
    ("NoDeviceConnectedError", "none", "No iPhone found. Check the cable."),
    ("Find My", "findmy", "Turn off Find My on the new iPhone first: Settings → "
     "[name] → Find My → Find My iPhone → off."),
    ("FMiP", "findmy", "Turn off Find My on the new iPhone first: Settings → "
     "[name] → Find My → Find My iPhone → off."),
    ("ConnectionFailedToUsbmuxdError", "tool",
     "Apple Mobile Device Support isn't running. Install the Apple Devices "
     "app (or iTunes) and plug the iPhone in again."),
    ("Failed to connect to usbmuxd", "tool",
     "Apple Mobile Device Support isn't running. Install the Apple Devices "
     "app (or iTunes) and plug the iPhone in again."),
]


def classify(stderr):
    for needle, code, msg in ERRORS:
        if needle in stderr:
            return DeviceError(code, msg)
    last = [l for l in stderr.strip().splitlines() if l.strip()]
    return DeviceError("error", (last[-1] if last else "unknown error")[-300:])


def parse_json(text):
    """The JSON document in a CLI's stdout (log lines may surround it)."""
    text = text.strip()
    for opener in ("{", "["):
        i = text.find(opener)
        if i >= 0:
            try:
                return json.loads(text[i:])
            except ValueError:
                continue
    raise ValueError("no JSON in output")


class Tools:
    """Runs the CLIs. Replaced by a fake in the tests."""

    def __init__(self, env=None):
        self.env = {**os.environ, **(env or {}),
                    "PYTHONIOENCODING": "utf-8", "NO_COLOR": "1",
                    "TERM": "dumb"}
        self.proc = None

    def kill(self):
        p = self.proc
        if p and p.poll() is None:
            try:
                p.kill()
            except OSError:
                pass

    def run(self, tool, args, timeout=60, on_line=None):
        """Returns (rc, stdout, stderr). `on_line` gets each stderr chunk as it
        arrives (progress bars use \\r, so chunks split on \\r and \\n)."""
        cmd = tool_cmd(tool) + list(args)
        flags = 0x08000000 if os.name == "nt" else 0   # CREATE_NO_WINDOW
        try:
            p = subprocess.Popen(cmd, stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, env=self.env,
                                 creationflags=flags)
        except OSError as e:
            raise DeviceError("tool", f"could not start {tool}: {e}")
        self.proc = p
        if on_line is None:
            try:
                out, err = p.communicate(timeout=timeout)
            except subprocess.TimeoutExpired:
                p.kill()
                p.communicate()
                raise DeviceError("timeout", f"{tool} {args[0]} timed out")
            return p.returncode, out.decode("utf-8", "replace"), \
                err.decode("utf-8", "replace")
        # Streaming: read stderr incrementally for progress, stdout at the end.
        import threading
        out_buf = []
        t = threading.Thread(target=lambda: out_buf.append(p.stdout.read()),
                             daemon=True)
        t.start()
        err_all = []
        buf = b""
        while True:
            ch = p.stderr.read(1)
            if not ch:
                break
            if ch in (b"\r", b"\n"):
                if buf:
                    line = buf.decode("utf-8", "replace")
                    err_all.append(line)
                    try:
                        on_line(line)
                    except Exception:
                        pass
                buf = b""
            else:
                buf += ch
        if buf:
            err_all.append(buf.decode("utf-8", "replace"))
        try:
            p.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            p.kill()
            raise DeviceError("timeout", f"{tool} {args[0]} timed out")
        t.join(5)
        out = (out_buf[0] if out_buf else b"").decode("utf-8", "replace")
        return p.returncode, out, "\n".join(err_all)


class Device:
    """One operation per method; each raises DeviceError with a code the page
    turns into an instruction ("unlock", "tap Trust", ...)."""

    def __init__(self, tools=None):
        self.tools = tools or Tools()

    def _pmd(self, args, udid=None, timeout=60, on_line=None, want_json=True):
        a = list(args) + (["--udid", udid] if udid else [])
        rc, out, err = self.tools.run("pymobiledevice3", a, timeout, on_line)
        if rc != 0:
            raise classify(err or out)
        if not want_json:
            return out
        try:
            return parse_json(out)
        except ValueError:
            raise DeviceError("error", f"unexpected output from {args[0]} "
                                       f"{args[1] if len(args) > 1 else ''}")

    def list(self):
        """iPhones on USB: [{udid, name, model, ios}]. Doesn't need trust."""
        try:
            raw = self._pmd(["usbmux", "list", "--usb"], timeout=20)
        except DeviceError as e:
            if e.code == "none":
                return []
            raise
        out = []
        for d in raw if isinstance(raw, list) else []:
            if isinstance(d, str):
                d = {"UniqueDeviceID": d}
            udid = d.get("UniqueDeviceID") or d.get("Identifier") or ""
            if not udid:
                continue
            out.append({"udid": udid, "name": d.get("DeviceName") or "",
                        "model": d.get("ProductType") or "",
                        "ios": d.get("ProductVersion") or "",
                        "class": d.get("DeviceClass") or ""})
        return out

    def info(self, udid):
        """Full lockdown values. Raises trust/locked if not paired yet."""
        return self._pmd(["lockdown", "info"], udid, timeout=25)

    def pair(self, udid):
        """Shows "Trust This Computer?" on the iPhone. Raises until tapped."""
        self._pmd(["lockdown", "pair"], udid, timeout=40, want_json=False)

    def battery_health(self, udid):
        """Battery health % and cycle count from `diagnostics battery`.

        Apple exposes DesignCapacity, AppleRawMaxCapacity (what it now holds)
        and CycleCount. Health % = max / design * 100. Keys sometimes sit a
        level down, so it's searched recursively. Confirmed against a real
        iPhone on first use; this one call is where any fix lands."""
        raw = self._pmd(["diagnostics", "battery"], udid, timeout=40)

        def find(obj, key):
            if isinstance(obj, dict):
                for k, v in obj.items():
                    if k == key and isinstance(v, (int, float)):
                        return v
                    r = find(v, key)
                    if r is not None:
                        return r
            elif isinstance(obj, list):
                for v in obj:
                    r = find(v, key)
                    if r is not None:
                        return r
            return None

        design = find(raw, "DesignCapacity")
        maxcap = find(raw, "AppleRawMaxCapacity") or find(raw, "MaxCapacity")
        cycles = find(raw, "CycleCount")
        pct = round(maxcap / design * 100) if design and maxcap else None
        return {"max_capacity_pct": pct, "cycle_count": cycles,
                "design_mah": design, "max_mah": maxcap}

    def panic_count(self, udid):
        """How many panic / crash logs the iPhone is holding (a sign of a bad
        board or part). Best-effort — 0 if the crash service answers empty."""
        out = self._pmd(["crash", "ls"], udid, timeout=60, want_json=False)
        panics = [l for l in out.splitlines()
                  if re.search(r"panic", l, re.I) and l.strip().lower().endswith((".ips", ".panic", ".plist"))]
        return len(panics)

    def apps(self, udid):
        return self._pmd(["apps", "list", "--type", "Any"], udid, timeout=90)

    def profiles(self, udid):
        return self._pmd(["profile", "list"], udid, timeout=30)

    def cloud_configuration(self, udid):
        try:
            return self._pmd(["profile", "cloud-configuration"], udid,
                             timeout=30) or {}
        except DeviceError:
            return {}

    def encryption_on(self, udid):
        out = self._pmd(["backup2", "encryption"], udid, timeout=30,
                        want_json=False)
        return out.strip().lower().endswith("on")

    def set_encryption(self, udid, on, password, workdir):
        self._pmd(["backup2", "encryption", "--backup-directory", str(workdir),
                   "on" if on else "off", password], udid, timeout=300,
                  want_json=False)

    def backup(self, udid, directory, on_percent):
        def line(s):
            m = re.search(r"(\d{1,3}(?:\.\d+)?)%", s)
            if m:
                on_percent(min(100.0, float(m.group(1))))
        self._pmd(["backup2", "backup", "--full", str(directory)], udid,
                  timeout=4 * 3600, on_line=line, want_json=False)

    # ------------------------------------------------------------ data transfer
    def afc_ls(self, udid, path, recursive=True):
        """Paths under /var/mobile/Media/<path> (files and folders)."""
        out = self._pmd(["afc", "ls"] + (["-r"] if recursive else []) + [path],
                        udid, timeout=600, want_json=False)
        return [l.strip() for l in out.splitlines() if l.strip()]

    def afc_pull(self, udid, remote, local, on_line=None):
        """Copy a file or folder off the iPhone (keeps modification times)."""
        self._pmd(["afc", "pull", "--ignore-errors", remote, str(local)], udid,
                  timeout=6 * 3600, on_line=on_line or (lambda s: None),
                  want_json=False)

    def restore(self, udid, directory, source, password, on_percent):
        """Put a backup (made from iPhone `source`) onto iPhone `udid`."""
        def line(s):
            m = re.search(r"(\d{1,3}(?:\.\d+)?)%", s)
            if m:
                on_percent(min(100.0, float(m.group(1))))
        args = ["backup2", "restore", "--system", "--reboot", "--settings",
                "--source", source]
        if password:
            args += ["--password", password]
        self._pmd(args + [str(directory)], udid, timeout=6 * 3600,
                  on_line=line, want_json=False)

    # ------------------------------------------------------------ firmware restore
    def recovery_info(self, udid):
        """Best-effort: is the iPhone tied to an Apple ID (Activation Lock). A
        locked, never-trusted iPhone may not answer, so it's unknown until the
        Setup activation screen after an erase."""
        try:
            li = self.info(udid)
        except DeviceError as e:
            return {"known": False, "reason": e.code}
        return {"known": True, "activation_state": li.get("ActivationState", ""),
                "name": li.get("DeviceName", ""), "model": li.get("ProductType", ""),
                "ios": li.get("ProductVersion", "")}

    def enter_recovery(self, udid):
        """Put the iPhone into recovery mode over USB (no buttons, no passcode)."""
        self._pmd(["restore", "enter-recovery"], udid, timeout=90, want_json=False)

    def exit_recovery(self, ident):
        """Bring it back out of recovery (if the tech cancels before flashing)."""
        self.tools.run("pymobiledevice3", ["restore", "exit-recovery", str(ident)], timeout=90)

    def restore_firmware(self, ipsw, erase, on_percent, udid=None):
        """Flash an IPSW. erase=False is an *update* install that keeps the data
        partition (the tech must know the passcode); erase=True wipes it.

        Uses pymobiledevice3's own restore (the tool bundled with the helper):
          erase:  pymobiledevice3 restore restore --erase <ipsw>
          update: pymobiledevice3 restore restore <ipsw>
        The restore puts the device into recovery itself and auto-detects the
        single connected iPhone. The exact subcommand/flags are confirmed on the
        first real iPhone; the one call lives here so that's a quick change."""
        def line(s):
            m = re.search(r"(\d{1,3}(?:\.\d+)?)%", s)
            if m:
                on_percent(min(100.0, float(m.group(1))))
        args = ["restore", "restore"] + (["--erase"] if erase else []) + [str(ipsw)]
        rc, out, err = self.tools.run("pymobiledevice3", args, timeout=6 * 3600, on_line=line)
        if rc != 0:
            raise DeviceError("error", (err or out or "restore failed").strip()[:300])
        return out


class Mvt:
    def __init__(self, tools=None, data_dir=None):
        env = {"MVT_DATA_FOLDER": str(data_dir)} if data_dir else {}
        self.tools = tools or Tools(env)

    def _run(self, args, timeout, on_line=None):
        rc, out, err = self.tools.run("mvt-ios", args, timeout, on_line)
        if rc != 0:
            last = [l for l in (err or out).splitlines() if l.strip()]
            raise DeviceError("error", "MVT: " + (last[-1] if last else
                                                  f"exit {rc}")[-300:])
        return out + err

    def download_iocs(self):
        return self._run(["download-iocs"], 300)

    def decrypt(self, backup, dest, password):
        # Password through the environment, not argv, so it isn't visible
        # in the process list.
        self.tools.env["MVT_IOS_BACKUP_PASSWORD"] = password
        try:
            return self._run(["decrypt-backup", "-d", str(dest), str(backup)],
                             3600)
        finally:
            self.tools.env.pop("MVT_IOS_BACKUP_PASSWORD", None)

    def check(self, backup, output, on_line=None):
        return self._run(["check-backup", "-o", str(output), str(backup)],
                         3600, on_line)
