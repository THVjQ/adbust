"""Restore / erase an iPhone with a firmware (IPSW) flash.

Two modes, chosen by the tech:
  update  the passcode is KNOWN (ghost-touch / cracked-screen lockout, boot
          loop): an update install reflashes the system and keeps the data
          partition, clearing the lockout so the customer types their passcode.
  erase   the passcode is UNKNOWN: the iPhone is wiped.

Either way the firmware is the current signed build, fetched from Apple into a
cache on this PC (firmware.py) and reused next time. Nothing here gets past
Activation Lock: if Find My was on, the iPhone still asks for the Apple ID at
Setup afterwards, and the job reports that.
"""

import threading

from . import firmware
from .device import DeviceError, Tools


class RestoreJobs:
    def __init__(self, helper, catalog=None, cache=None):
        self.h = helper
        self.catalog = catalog or firmware.Catalog()
        self.cache = cache or firmware.Cache(helper.root / "ipsw")
        try:
            self.cache.sweep()
        except Exception:
            pass

    def firmware_for(self, body):
        """Preview: the IPSW this iPhone would get, its size, and if it's cached."""
        udid = self.h._udid(body)
        info = self.h.device.info(udid)
        fw = self.catalog.pick(info.get("ProductType", ""), info.get("ProductVersion"))
        d = fw.as_dict()
        d["cached"] = self.cache.have(fw) is not None
        d["device"] = {"name": info.get("DeviceName", ""), "model": info.get("ProductType", ""),
                       "ios": info.get("ProductVersion", "")}
        return d

    def cache_status(self):
        return {"files": self.cache.usage()}

    def start(self, body):
        mode = str(body.get("mode") or "")
        if mode not in ("update", "erase"):
            raise DeviceError("error", "Choose keep-data (update) or erase.")
        udid = self.h._udid(body)
        from .server import Job
        with self.h.lock:
            if any(j.state == "running" for j in self.h.jobs.values()):
                raise DeviceError("busy", "The helper is already busy with another job.")
            job = Job("restore")
            self.h.jobs[job.id] = job
        threading.Thread(target=self._run, args=(job, udid, mode), daemon=True).start()
        return job

    def _run(self, job, udid, mode):
        tools = Tools()
        job.tools = tools
        dev = self.h.device_factory(tools)
        erase = mode == "erase"

        def stage(text, pct=None, ask=""):
            if job.cancel.is_set():
                raise DeviceError("cancelled", "Cancelled.")
            job.stage, job.ask = text, ask
            if pct is not None:
                job.progress = pct

        try:
            stage("Reading the iPhone…", 1)
            info = dev.info(udid)
            identifier = info.get("ProductType", "")
            current = info.get("ProductVersion", "")
            if not identifier:
                raise DeviceError("error", "Couldn't read the iPhone model.")

            stage("Finding the firmware Apple is signing…", 3)
            fw = self.catalog.pick(identifier, current)

            if self.cache.have(fw):
                stage(f"Using the cached iOS {fw.version} ({fw.size // (1 << 20)} MB).", 60)
            else:
                def dl(got, total):
                    job.progress = 3 + (got / total * 57 if total else 0)
                    job.stage = (f"Downloading iOS {fw.version} from Apple… "
                                 f"{got // (1 << 20)} of {(total or fw.size) // (1 << 20)} MB")
                    if job.cancel.is_set():
                        tools.kill()
                stage(f"Downloading iOS {fw.version} from Apple…", 3,
                      ask="First iPhone of this model downloads the firmware; later ones reuse it.")
                self.cache.download(fw, on_progress=dl)
            ipsw = self.cache.path(fw)

            stage("Putting the iPhone into recovery mode…", 61,
                  ask="Keep the iPhone plugged in.")
            dev.enter_recovery(udid)

            def fp(p):
                job.progress = 62 + p * 0.36
                if job.cancel.is_set():
                    tools.kill()
            stage("Erasing and reinstalling iOS…" if erase else "Reinstalling iOS, keeping data…", 62,
                  ask="Leave the iPhone alone until it restarts (10-20 min). "
                      "Unplugging now can brick it.")
            dev.restore_firmware(ipsw, erase, fp, udid=udid)

            stage("Checking Apple ID / Activation Lock…", 98)
            act = dev.recovery_info(udid)
            self.cache.have(fw)        # mark the firmware used today
            locked = act.get("activation_state") not in ("", "Activated", "Unactivated") or \
                act.get("known") is False
            job.result = {
                "mode": mode,
                "firmware": fw.as_dict(),
                "device": {"name": info.get("DeviceName", ""), "model": identifier, "ios": fw.version},
                "activation": act,
                "next": ("Keep-data: when it restarts, the customer enters their passcode and "
                         "everything is there." if not erase else
                         "Erased: it starts at the Setup screen.") +
                        (" If it asks to sign in to the previous Apple ID (Activation Lock), the "
                         "customer needs that Apple ID and password; without it the iPhone can't be "
                         "set up." if erase else ""),
            }
            job.stage = "Reinstalled, data kept." if not erase else "Erased and reinstalled."
            job.ask = ""
            job.progress = 100
            job.state = "done"
        except DeviceError as e:
            job.state = "cancelled" if e.code == "cancelled" or job.cancel.is_set() else "error"
            job.message = str(e)
        except Exception as e:
            job.state = "error"
            job.message = f"{type(e).__name__}: {e}"[:300]
        finally:
            job.ask = ""
