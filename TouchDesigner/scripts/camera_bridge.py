"""Publish TouchDesigner camera frames to the external tracker.

macOS hands a camera to one client at a time. If both the webcam TOP and the
Python tracker open the FaceTime camera, one of them gets a black feed (this
is exactly what produced the "big black screen": the tracker had the camera
and TD's webcam TOP returned zeros). The installation needs both the live
background *and* landmarks, so ownership has to be exclusive.

TouchDesigner owns the camera. Each rendered frame (capped at 30 Hz) is
copied into a small shared-memory ring; `hand_tracker.py --shm` attaches to
that ring instead of calling `cv2.VideoCapture`. No second camera client, no
file churn, no sockets for pixels — only the landmark datagrams still use UDP.

Layout (two slots, so the tracker never reads a half-written frame):

    slot = counter % 2
    +0   magic  b"ARC1"
    +4   uint64 counter (TD frame number)
    +12  uint32 width
    +16  uint32 height
    +32  width*height*3 RGB bytes

TD writes the payload first and the counter last; the tracker reads the
counter first and copies the payload immediately. The slot it just read is
not reused for two frames (~33 ms at 60 FPS), which is far longer than the
copy takes.
"""
import multiprocessing.shared_memory as _shm
import struct
import sys
import time

NAME = "arcane_cam"
WIDTH = 640
HEIGHT = 360
CHANNELS = 3
FRAME_BYTES = WIDTH * HEIGHT * CHANNELS
HEADER = 32
SLOT_BYTES = HEADER + FRAME_BYTES
SLOTS = 2
MAGIC = b"ARC1"
SIZE = SLOT_BYTES * SLOTS

_STATE_KEY = "_arcane_camera_bridge"


class CameraBridge:
    """One shared-memory ring, created or adopted by TouchDesigner."""

    def __init__(self, name=NAME, width=WIDTH, height=HEIGHT):
        self.name = name
        self.width = int(width)
        self.height = int(height)
        self.frame_bytes = self.width * self.height * CHANNELS
        self.slot_bytes = HEADER + self.frame_bytes
        self.size = self.slot_bytes * SLOTS
        self._counter = 0
        self._shm = self._open()
        self._closed = False

    def _open(self):
        try:
            existing = _shm.SharedMemory(name=self.name, create=False)
        except FileNotFoundError:
            existing = None
        except OSError:
            existing = None
        if existing is not None:
            if existing.size >= self.size:
                return existing
            try:
                existing.close()
                existing.unlink()
            except OSError:
                pass
        shm = _shm.SharedMemory(name=self.name, create=True,
                                size=self.size)
        # Fresh shared memory is zero-filled, but be explicit: a stale ring
        # from a crashed TD must not look like a valid frame.
        for i in range(0, self.size, 4096):
            shm.buf[i:i + min(4096, self.size - i)] = b"\0" * min(
                4096, self.size - i)
        return shm

    def publish(self, rgb):
        """Copy one RGB frame. `rgb` must be exactly width*height*3 bytes."""
        if self._closed or len(rgb) != self.frame_bytes:
            return False
        slot = self._counter % SLOTS
        off = slot * self.slot_bytes
        buf = self._shm.buf
        buf[off:off + 4] = MAGIC
        buf[off + 12:off + 16] = struct.pack("<I", self.width)
        buf[off + 16:off + 20] = struct.pack("<I", self.height)
        buf[off + HEADER:off + HEADER + self.frame_bytes] = rgb
        # Counter last: the tracker treats a slot as valid only once its
        # counter has been written.
        buf[off + 4:off + 12] = struct.pack("<Q", self._counter)
        self._counter += 1
        return True

    def close(self):
        if not self._closed:
            self._closed = True
            try:
                self._shm.close()
            except OSError:
                pass

    def unlink(self):
        try:
            self._shm.unlink()
        except OSError:
            pass


def _state():
    state = getattr(sys, "_arcane_camera_bridge_state", None)
    if state is None:
        state = {"bridge": None, "error": None}
        setattr(sys, "_arcane_camera_bridge_state", state)
    return state


def shared_bridge():
    """The process-wide bridge, or None while it cannot be created."""
    state = _state()
    if state["bridge"] is not None:
        return state["bridge"]
    try:
        state["bridge"] = CameraBridge()
        state["error"] = None
    except OSError as exc:
        state["error"] = str(exc)
    return state["bridge"]


def reset_bridge():
    state = _state()
    bridge = state["bridge"]
    state["bridge"] = None
    if bridge is not None:
        bridge.close()
    return bridge