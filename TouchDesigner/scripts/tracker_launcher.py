"""Start and stop the external MediaPipe tracker from inside TouchDesigner.

Why this exists: macOS grants camera access per application. Running
`hand_tracker.py` from a terminal requires granting *that* terminal access,
which is why the tracker used to be a separate manual step (and why its
`--show` preview was easy to mistake for the artwork). TouchDesigner already
has camera access for the webcam TOP, and a child process launched by TD
inherits that authorization — verified by opening `cv2.VideoCapture(0)` from
a TD-spawned Python and reading a frame while the webcam TOP was live.

So the project can be self-starting: open ARCANE.toe, TouchDesigner launches
the tracker headless, and the hand data arrives over the usual UDP link. No
terminal, and no green landmark preview window.

The pid file lives beside the project, not in /tmp, so a stale tracker can be
identified and stopped on the next launch. A tracker started this way also
watches its parent pid and exits when TouchDesigner does, so quitting the
project does not leave a camera-owning process behind.
"""
import os
import subprocess
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT = os.path.dirname(HERE)                    # .../TouchDesigner
REPO = os.path.dirname(PROJECT)                    # .../HOBBY
PID_FILE = os.path.join(PROJECT, ".tracker.pid")
LOG_FILE = os.path.join(PROJECT, "tracker.log")
TRACKER = os.path.join(HERE, "hand_tracker.py")
def _discover_python():
    """Tracker interpreter: $ARCANE_PYTHON, else PATH python3, else common
    installs (Anaconda/Homebrew). Never assume one machine's layout."""
    import shutil
    env = os.environ.get("ARCANE_PYTHON")
    if env and os.path.isfile(env):
        return env
    found = shutil.which("python3")
    if found:
        return found
    for cand in ("/opt/anaconda3/bin/python3", "/opt/homebrew/bin/python3",
                 "/usr/local/bin/python3", "/usr/bin/python3"):
        if os.path.isfile(cand):
            return cand
    return "python3"


PYTHON = _discover_python()
SHM_NAME = "arcane_cam"


def _read_pid():
    try:
        with open(PID_FILE, "r") as handle:
            return int(handle.read().strip())
    except (OSError, ValueError):
        return None


def _command(pid):
    """The command line for `pid`, or '' when it no longer exists."""
    try:
        result = subprocess.run(
            ["ps", "-p", str(int(pid)), "-o", "command="],
            capture_output=True, text=True, timeout=2)
    except (OSError, subprocess.SubprocessError):
        return ""
    return (result.stdout or "").strip()


def running():
    """Pid of a live tracker started by this launcher, else None.

    The command-line check guards against pid reuse: a recycled pid that now
    belongs to some other process is not treated as our tracker.
    """
    pid = _read_pid()
    if not pid:
        return None
    if "hand_tracker.py" not in _command(pid):
        return None
    return pid


def stop(timeout=3.0):
    """Stop a tracker started by this launcher. True if one was stopped."""
    pid = running()
    if not pid:
        _forget()
        return False
    try:
        os.kill(pid, 15)
        deadline = time.time() + timeout
        while time.time() < deadline:
            if not _command(pid):
                break
            time.sleep(0.1)
        if _command(pid):
            os.kill(pid, 9)
    except OSError:
        pass
    _forget()
    return True


def _forget():
    try:
        os.remove(PID_FILE)
    except OSError:
        pass


def start(extra=None, wait=1.5):
    """Launch the tracker headless if it is not already running.

    Returns (pid, note). `note` is "running", "started" or "failed: ...",
    which the startup DAT writes into the log so a camera/model failure is
    visible instead of silently showing a dead camera.
    """
    pid = running()
    if pid:
        return pid, "running"

    args = [PYTHON, TRACKER, "--parent-pid", str(os.getpid()),
            "--shm", SHM_NAME]
    args.extend(extra or [])

    log = open(LOG_FILE, "ab")
    try:
        log.write(("\n--- %s launch: %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"),
                                              " ".join(args))).encode())
        log.flush()
        proc = subprocess.Popen(
            args, cwd=REPO, stdout=log, stderr=subprocess.STDOUT,
            start_new_session=True)
    except OSError as exc:
        log.close()
        return None, "failed: %s" % exc
    finally:
        try:
            log.close()
        except OSError:
            pass

    with open(PID_FILE, "w") as handle:
        handle.write(str(proc.pid))

    if wait:
        deadline = time.time() + float(wait)
        while time.time() < deadline:
            if proc.poll() is not None:
                return None, "failed: exited %s (see %s)" % (
                    proc.returncode, LOG_FILE)
            if proc.poll() is None and time.time() > deadline - 0.2:
                break
            time.sleep(0.1)
    if proc.poll() is not None:
        _forget()
        return None, "failed: exited %s (see %s)" % (proc.returncode, LOG_FILE)
    return proc.pid, "started"


def status():
    """Small dict for a status DAT / diagnostics."""
    pid = running()
    return {"pid": pid, "log": LOG_FILE, "tracker": TRACKER,
            "python": PYTHON}
