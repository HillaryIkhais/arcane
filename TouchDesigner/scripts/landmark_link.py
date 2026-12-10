"""UDP landmark link — external camera tracker -> TouchDesigner.

The interaction core never learns where landmarks come from: it only ever
reads rows in the `INPUT/hands` schema (see `runtime_driver.row_to_hand`).
This module is the transport for the real one:

    camera -> MediaPipe (separate process) -> UDP -> LandmarkLink -> rows

Why UDP on loopback rather than an OSC DAT or a file:
  * one datagram = one detector frame, so the `frame` column that the
    hysteresis gate dedupes on survives the trip intact;
  * loopback UDP is sub-millisecond and needs no operator inside TD to be
    wired up by hand;
  * the receiver is plain CPython, so it is unit-testable with real sockets
    and no TouchDesigner running.

Liveness, not interaction logic: `stale_after` drops to "no hands observed"
when the tracker goes quiet. That never changes session state (absence is
not a pose — `RuntimeDriver.feed` emits no edge for it); it only stops a
dead tracker from leaving a hand frozen on screen forever.
"""
import json
import socket
import sys
import time

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 7100

LANDMARK_COUNT = 21
# role, pose, confidence, frame, then 21 x/y/z triples
ROW_WIDTH = 4 + LANDMARK_COUNT * 3

# The only values the `role` column of INPUT/hands may ever hold. Kept here
# rather than imported so this transport stays free of the interaction core;
# tests/test_landmark_link.py asserts it matches runtime_driver.
VALID_ROLES = ("left", "right")

# A detector frame larger than this is not plausible; it means the sender is
# broken rather than merely slow, so drop it instead of trusting it.
MAX_PACKET_BYTES = 64 * 1024


def encode(tracker_frame, hands):
    """Build the datagram a tracker sends once per detector frame.

    `hands` is a list of dicts: {"role", "confidence", "landmarks"} with
    landmarks a list of 21 points. A point may be an (x, y, z) sequence or an
    {"x", "y", "z"} dict — both spellings occur in this project (the camera
    tracker emits sequences, `synthetic_hands` emits dicts) and the wire
    format is the same either way.
    """
    payload = {"frame": int(tracker_frame), "hands": []}
    for hand in hands or ():
        landmarks = []
        for lm in hand.get("landmarks") or ():
            if isinstance(lm, dict):
                x, y = lm.get("x"), lm.get("y")
                z = lm.get("z")
            else:
                x, y = (lm[0], lm[1])
                z = lm[2] if len(lm) > 2 else 0.0
            landmarks.append([float(x), float(y),
                              float(z) if z is not None else 0.0])
        payload["hands"].append({
            "role": str(hand.get("role", "")).strip().lower(),
            "confidence": float(hand.get("confidence", 0.0)),
            "landmarks": landmarks,
        })
    return json.dumps(payload, separators=(",", ":")).encode("utf-8")


def decode(datagram, valid_roles=VALID_ROLES):
    """Datagram -> (tracker_frame, rows) in the `INPUT/hands` schema.

    Returns (None, None) when the packet is unusable, so a corrupt packet
    reads as "nothing observed" rather than as a neutral pose. Rows with an
    unrecognised role are dropped here rather than handed to the driver: the
    link's whole job is to emit rows in that schema, and a role outside
    {left, right} is not one.
    """
    if not datagram or len(datagram) > MAX_PACKET_BYTES:
        return None, None
    try:
        payload = json.loads(datagram.decode("utf-8"))
        tracker_frame = int(payload["frame"])
        hands = payload.get("hands") or []
    except (ValueError, KeyError, TypeError, UnicodeDecodeError):
        return None, None

    rows = []
    for hand in hands:
        role = str(hand.get("role", "")).strip().lower()
        landmarks = hand.get("landmarks") or []
        if role not in valid_roles or len(landmarks) != LANDMARK_COUNT:
            continue                       # never emit a half-formed row
        row = [role, "", repr(float(hand.get("confidence", 0.0))),
               str(tracker_frame)]
        for lm in landmarks:
            try:
                row.extend((repr(float(lm[0])), repr(float(lm[1])),
                            repr(float(lm[2]))))
            except (TypeError, ValueError, IndexError):
                row = None
                break
        if row is not None:
            rows.append(row)
    return tracker_frame, rows


class LandmarkLink:
    """Non-blocking UDP receiver holding the most recent detector frame.

    The link is sticky between packets: `pull()` keeps returning the last
    frame until a new one arrives. That matters because the render loop
    (60 FPS) runs faster than the detector (30 FPS) — re-reporting the same
    frame is a no-op for `RuntimeDriver`, which dedupes on the `frame`
    column, whereas reporting nothing would make the hand flicker in and out
    of existence twice per detector frame.
    """

    def __init__(self, host=DEFAULT_HOST, port=DEFAULT_PORT, bufsize=65535,
                 stale_after=0.5, clock=time.monotonic):
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        # Deliberately NO SO_REUSEADDR. On macOS/BSD that flag lets a second
        # UDP socket bind the same port and silently steal half the incoming
        # datagrams — which looks exactly like "the tracker stopped sending".
        # Failing the bind instead makes the conflict visible and lets the
        # caller retry once the old socket is gone.
        self._sock.bind((host, int(port)))
        self._sock.setblocking(False)
        self._bufsize = int(bufsize)
        self._stale_after = float(stale_after)
        self._clock = clock
        self._rows = None
        self._received_at = None
        self.packets = 0
        self.malformed = 0
        self.last_frame = None

    @property
    def active(self):
        """True once the tracker has spoken at all."""
        return self._received_at is not None

    @property
    def fresh(self):
        """True while the last packet is recent enough to trust."""
        if self._received_at is None:
            return False
        if self._stale_after <= 0:
            return True
        return (self._clock() - self._received_at) <= self._stale_after

    def pull(self):
        """Drain the socket and return the current rows (possibly empty).

        Returns None when no tracker has ever connected, which tells the
        caller to fall back to the `INPUT/hands` table instead.
        """
        latest = None
        while True:
            try:
                data, _ = self._sock.recvfrom(self._bufsize)
            except (BlockingIOError, OSError):
                break
            frame, rows = decode(data)
            if frame is None:
                self.malformed += 1
                continue
            self.packets += 1
            self.last_frame = frame
            latest = rows          # newest packet wins; never mix frames
        if latest is not None:
            self._rows = latest
            self._received_at = self._clock()
        if not self.active:
            return None
        if not self.fresh:
            return []              # tracker went quiet: hands are absent
        return list(self._rows or ())

    def close(self):
        try:
            self._sock.close()
        except OSError:
            pass


def select_rows(link, table_rows=()):
    """Pick this frame's landmark source: camera tracker, else the table.

    The camera wins once it has ever spoken. Falling back to `INPUT/hands`
    after that would resurrect whatever stale rows the table still holds, so
    a tracker that has started but momentarily sent nothing correctly reads
    as "no hands observed" instead.

    Before the first packet — and when there is no link at all, because the
    socket could not be bound — the table is the source, so a table-driven
    setup keeps working with no tracker running.
    """
    if link is None:
        return list(table_rows)
    rows = link.pull()
    if not link.active:
        return list(table_rows)
    return list(rows or ())


# ---------------------------------------------------------------------------
# Process-wide shared link.
#
# The per-frame entry point lives in an Execute DAT whose module namespace is
# rebuilt whenever its text changes, and `frame_driver` deliberately drops this
# module from `sys.modules` on every rebuild so edits take effect. That means
# a registry stored as a module global is itself replaced: the new module
# starts empty while the previous `LandmarkLink` (and its still-bound socket)
# survives inside TouchDesigner's old DAT namespace. The new module then fails
# to bind with EADDRINUSE on every retry and nothing ever listens again.
#
# Two defences, both process-wide:
#   1. the registry lives on the `sys` module, which is never rebuilt;
#   2. if a bind still fails because an older instance owns the port, adopt
#      that instance instead of opening a second socket (adoption is limited
#      to our own class, so a port held by any other code still fails loudly —
#      see `test_link_refuses_to_share_a_port`).
# ---------------------------------------------------------------------------
_STATE_KEY = "_arcane_landmark_link_state"


def _shared_state():
    """The registry, stored on `sys` so module reloads cannot orphan it."""
    state = getattr(sys, _STATE_KEY, None)
    if state is None:
        state = {"link": None, "error": None, "next_retry": 0.0}
        setattr(sys, _STATE_KEY, state)
    return state


# Kept as a module alias for tests and diagnostics; it is the same dict that
# lives on `sys`, so a reload re-aliases it rather than starting over.
_shared = _shared_state()


def _adopt_orphaned_link(host, port):
    """Find a still-alive LandmarkLink bound to host:port after a reload.

    Only instances of this class are considered. A raw socket held by another
    part of the app is *not* adopted or closed: sharing a port silently would
    split datagrams, so that case must keep failing.
    """
    if int(port) <= 0:
        return None                      # port 0 means "any", nothing to match
    import gc
    for obj in gc.get_objects():
        if obj.__class__.__name__ != "LandmarkLink":
            continue
        try:
            name = obj._sock.getsockname()
        except (AttributeError, OSError):
            continue
        if name and name[0] == host and int(name[1]) == int(port):
            return obj
    return None


def shared_link(retry_seconds=2.0, **kwargs):
    """The one LandmarkLink for this process, or None while unavailable."""
    state = _shared_state()
    if state["link"] is not None:
        return state["link"]
    now = time.monotonic()
    if now < state["next_retry"]:
        return None
    try:
        state["link"] = LandmarkLink(**kwargs)
        state["error"] = None
    except OSError as exc:
        adopted = _adopt_orphaned_link(kwargs.get("host", DEFAULT_HOST),
                                       kwargs.get("port", DEFAULT_PORT))
        if adopted is not None:
            state["link"] = adopted
            state["error"] = None
            state["next_retry"] = 0.0
        else:
            state["error"] = str(exc)
            state["next_retry"] = now + float(retry_seconds)
    return state["link"]


def shared_link_status():
    """Diagnostics for whatever is published to SESSION/snapshot."""
    state = _shared_state()
    link = state["link"]
    if link is None:
        return {"active": False, "packets": 0, "last_frame": -1,
                "malformed": 0, "error": state["error"] or "not bound"}
    return {"active": bool(link.active), "packets": link.packets,
            "last_frame": link.last_frame if link.last_frame is not None else -1,
            "malformed": link.malformed, "error": state["error"] or ""}
