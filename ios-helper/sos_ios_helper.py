"""SOS iOS Helper entry point.

    python sos_ios_helper.py                 # serve on 127.0.0.1:47320
    python sos_ios_helper.py --run pymobiledevice3 usbmux list
    python sos_ios_helper.py --run mvt-ios download-iocs
    python sos_ios_helper.py --version
    python sos_ios_helper.py --selftest     # bundled pieces load (CI smoke test)

`--run` exists for the frozen (PyInstaller) build, which has no separate
pymobiledevice3 / mvt-ios executables: the helper re-runs itself to call the
tool's main() inside the bundled interpreter.
"""

import os
import sys


def _reattach_stdio():
    """A windowed (no-console) build starts with sys.stdout/stderr = None.
    The parent helper hands the child real pipes, so wrap those fds."""
    import io
    for name, fd in (("stdout", 1), ("stderr", 2)):
        if getattr(sys, name) is None:
            try:
                setattr(sys, name, io.TextIOWrapper(
                    io.FileIO(fd, "w", closefd=False), encoding="utf-8",
                    line_buffering=True))
            except OSError:
                setattr(sys, name, open(os.devnull, "w"))


def run_tool(tool, args):
    _reattach_stdio()
    sys.argv = [tool] + args
    if tool == "pymobiledevice3":
        from pymobiledevice3.__main__ import main
    elif tool == "mvt-ios":
        from mvt.ios import main
    else:
        print(f"unknown tool {tool}", file=sys.stderr)
        return 2
    return main()


def selftest():
    """Checks the parts of a frozen build that only load on demand."""
    import tempfile
    from pathlib import Path
    import pillow_heif
    from PIL import Image
    import pyiosbackup  # noqa: F401  (reads iPhone backups)
    from soshelper.transfer import to_jpeg
    pillow_heif.register_heif_opener()
    d = Path(tempfile.mkdtemp())
    Image.new("RGB", (40, 30), (10, 120, 200)).save(d / "t.heic")
    jpg = to_jpeg(d / "t.heic")
    if not jpg or jpg[:3] != b"\xff\xd8\xff":
        print("selftest FAILED: HEIC -> JPEG", file=sys.stderr)
        return 1
    print("selftest ok", flush=True)
    return 0


def main():
    args = sys.argv[1:]
    if args[:1] == ["--run"] and len(args) >= 2:
        sys.exit(run_tool(args[1], args[2:]) or 0)
    from soshelper import VERSION
    if args[:1] == ["--version"]:
        print(VERSION)
        return
    if args[:1] == ["--selftest"]:
        _reattach_stdio()
        sys.exit(selftest())
    from soshelper.server import data_dir, serve
    if sys.stdout is None or sys.stderr is None:   # windowed build
        log = open(data_dir() / "helper.log", "a", encoding="utf-8", buffering=1)
        sys.stdout = sys.stdout or log
        sys.stderr = sys.stderr or log
    try:
        serve()
    except OSError as e:
        # Port already taken: most likely the helper is already running.
        print(f"SOS iOS Helper could not start: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
