"""Tests for the UDP landmark link (real sockets, no TouchDesigner).

Covers the transport contract the camera tracker depends on: one datagram is
one detector frame, the `frame` column survives the trip, a corrupt packet
reads as "nothing observed", and the link is sticky between packets so a
60 FPS render loop does not see a 30 FPS hand flicker.

UDP delivery on loopback is fast but NOT synchronous, so every receive test
waits for its packet instead of assuming it already landed — assuming
otherwise is flaky, especially on a machine under memory pressure.
"""
import socket
import sys
import os
import time

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

from landmark_link import (          # noqa: E402
    DEFAULT_PORT,
    LANDMARK_COUNT,
    ROW_WIDTH,
    VALID_ROLES,
    LandmarkLink,
    decode,
    encode,
    select_rows,
)

import runtime_driver as rd          # noqa: E402


def fake_hand(role="left", confidence=0.9, x=0.25, y=0.75):
    return {
        "role": role,
        "confidence": confidence,
        "landmarks": [[x + i * 0.001, y - i * 0.001, -0.01 * i]
                      for i in range(LANDMARK_COUNT)],
    }


def open_link(stale_after=0.5, clock=lambda: 0.0):
    """A link on an ephemeral port so tests never collide."""
    link = LandmarkLink(host="127.0.0.1", port=0, stale_after=stale_after,
                        clock=clock)
    return link, link._sock.getsockname()[1]


def send(port, payload):
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.sendto(payload, ("127.0.0.1", port))
    finally:
        sock.close()


def wait_for(link, condition, timeout=3.0):
    """Poll until `condition(link)` holds — UDP arrival is asynchronous."""
    deadline = time.time() + timeout
    while True:
        link.pull()
        if condition(link) or time.time() >= deadline:
            return
        time.sleep(0.005)


# -- encoding ---------------------------------------------------------------
def test_round_trip_preserves_frame_and_role():
    payload = encode(1234, [fake_hand("left"), fake_hand("right")])
    frame, rows = decode(payload)
    assert frame == 1234
    assert [r[0] for r in rows] == ["left", "right"]
    assert len(rows[0]) == ROW_WIDTH
    assert rows[0][3] == "1234"


def test_round_trip_feeds_the_driver():
    """The decoded row must be one `RuntimeDriver.feed` accepts."""
    payload = encode(7, [fake_hand("left")])
    _, rows = decode(payload)
    role, landmarks, frame = rd.row_to_hand(rows[0])
    assert role == "left"
    assert frame == "7"
    assert len(landmarks) == LANDMARK_COUNT
    assert abs(landmarks[0]["x"] - 0.25) < 1e-9


def test_valid_roles_match_the_driver():
    """Drift here would silently drop every hand the driver expects."""
    assert set(VALID_ROLES) == {rd.PRIMARY_ROLE, rd.SECONDARY_ROLE}


def test_garbage_is_rejected_not_guessed():
    assert decode(b"not json at all") == (None, None)
    assert decode(b"") == (None, None)
    assert decode(b'{"frame": "NaN", "hands": []}') == (None, None)
    assert decode(b'{"hands": []}') == (None, None)          # no frame


def test_wrong_landmark_count_is_dropped():
    import json
    payload = encode(3, [fake_hand()])
    broken = json.loads(payload.decode())
    broken["hands"][0]["landmarks"] = broken["hands"][0]["landmarks"][:5]
    frame, rows = decode(json.dumps(broken).encode())
    assert frame == 3
    assert rows == []                        # never a half-formed row


def test_unknown_role_is_dropped():
    payload = encode(4, [fake_hand(role="thumb")])
    frame, rows = decode(payload)
    assert frame == 4
    assert rows == []


def test_oversized_packet_is_rejected():
    assert decode(b"x" * (64 * 1024 + 1)) == (None, None)


def test_encode_accepts_dict_landmarks():
    """synthetic_hands emits {x,y,z} dicts; the camera tracker emits
    sequences. Both must produce the same wire row, or the synthetic source
    crashes the transport the moment it is used."""
    as_dicts = {
        "role": "left", "confidence": 0.9,
        "landmarks": [{"x": 0.25 + i * 0.001, "y": 0.75 - i * 0.001,
                       "z": -0.01 * i} for i in range(LANDMARK_COUNT)],
    }
    _, from_dicts = decode(encode(1, [as_dicts]))
    _, from_seqs = decode(encode(1, [fake_hand("left")]))
    assert from_dicts == from_seqs


def test_encode_rejects_a_hand_with_no_landmarks_point():
    """A missing z must not become a crash — it becomes 0.0."""
    hand = {"role": "left", "confidence": 1.0,
            "landmarks": [[0.5, 0.5] for _ in range(LANDMARK_COUNT)]}
    frame, rows = decode(encode(9, [hand]))
    assert frame == 9
    assert len(rows) == 1
    assert rows[0][6] == "0.0"          # lm0 z


# -- receiving --------------------------------------------------------------
def test_inactive_until_first_packet():
    link, port = open_link()
    try:
        assert link.active is False
        assert link.pull() is None            # None = "use INPUT/hands"
    finally:
        link.close()


def test_receives_rows_over_real_udp():
    clock = {"t": 0.0}
    link, port = open_link(clock=lambda: clock["t"])
    try:
        send(port, encode(42, [fake_hand("left", x=0.4)]))
        wait_for(link, lambda l: l.packets >= 1)
        assert link.active is True
        rows = link.pull()
        assert rows is not None
        assert len(rows) == 1
        assert rows[0][0] == "left"
        assert rows[0][3] == "42"
    finally:
        link.close()


def test_sticky_between_detector_frames():
    """A 60 FPS render loop must not see a 30 FPS hand vanish."""
    link, port = open_link()
    try:
        send(port, encode(1, [fake_hand("left")]))
        wait_for(link, lambda l: l.packets >= 1)
        first = link.pull()
        second = link.pull()                 # no new packet
        third = link.pull()
        assert first == second == third, "state must hold between packets"
        assert link.last_frame == 1
    finally:
        link.close()


def test_newest_packet_wins_within_one_drain():
    link, port = open_link()
    try:
        send(port, encode(10, [fake_hand("left", x=0.1)]))
        send(port, encode(11, [fake_hand("left", x=0.9)]))
        wait_for(link, lambda l: l.packets >= 2)
        rows = link.pull()
        assert len(rows) == 1
        assert rows[0][3] == "11", "an older frame must never follow a newer"
    finally:
        link.close()


def test_hand_leaving_sends_empty_not_stale():
    """A frame with no hands clears the row — that is how absence arrives."""
    link, port = open_link()
    try:
        send(port, encode(1, [fake_hand("left")]))
        wait_for(link, lambda l: l.packets >= 1)
        assert link.pull() != []
        send(port, encode(2, []))
        wait_for(link, lambda l: l.packets >= 2)
        assert link.pull() == []
    finally:
        link.close()


def test_stale_tracker_reports_absent_hands():
    clock = {"t": 0.0}
    link, port = open_link(stale_after=0.5, clock=lambda: clock["t"])
    try:
        send(port, encode(1, [fake_hand("left")]))
        wait_for(link, lambda l: l.packets >= 1)
        assert link.pull() != []
        clock["t"] = 0.6                      # tracker went quiet
        assert link.pull() == [], "dead tracker must not freeze a hand"
    finally:
        link.close()


def test_stale_after_zero_means_never_expire():
    clock = {"t": 0.0}
    link, port = open_link(stale_after=0.0, clock=lambda: clock["t"])
    try:
        send(port, encode(1, [fake_hand("left")]))
        wait_for(link, lambda l: l.packets >= 1)
        clock["t"] = 9999.0
        assert link.pull() != []
    finally:
        link.close()


def test_malformed_packets_do_not_kill_the_link():
    link, port = open_link()
    try:
        send(port, b"total nonsense")
        wait_for(link, lambda l: l.malformed >= 1)
        assert link.pull() is None            # nothing valid yet
        assert link.malformed == 1
        send(port, encode(5, [fake_hand("left")]))
        wait_for(link, lambda l: l.packets >= 1)
        assert link.pull()[0][3] == "5"       # still works after garbage
    finally:
        link.close()


def test_default_port_is_documented():
    assert DEFAULT_PORT == 7100


# -- source selection (camera vs INPUT/hands table) -------------------------
class StubLink:
    """A link in a known state, so select_rows can be tested without sockets."""

    def __init__(self, active, rows):
        self.active = active
        self._rows = rows

    def pull(self):
        return self._rows


TABLE_ROWS = [["left", "", "0.0", "1"] + ["0.5"] * (LANDMARK_COUNT * 3)]


def test_no_link_falls_back_to_the_table():
    assert select_rows(None, TABLE_ROWS) == TABLE_ROWS


def test_tracker_never_spoken_uses_the_table():
    link = StubLink(active=False, rows=None)
    assert select_rows(link, TABLE_ROWS) == TABLE_ROWS


def test_tracker_supplies_rows_once_it_has_spoken():
    rows = [["right", "", "0.9", "77"] + ["0.5"] * (LANDMARK_COUNT * 3)]
    link = StubLink(active=True, rows=rows)
    assert select_rows(link, TABLE_ROWS) == rows


def test_started_tracker_never_falls_back_to_stale_table_rows():
    """A tracker that has started must not resurrect the table's old rows."""
    link = StubLink(active=True, rows=[])
    assert select_rows(link, TABLE_ROWS) == []


# -- shared link: port ownership, singleton, retry --------------------------
def reset_shared():
    import landmark_link
    state = landmark_link._shared
    if state.get("link") is not None:
        try:
            state["link"].close()
        except OSError:
            pass
    state.update({"link": None, "error": None, "next_retry": 0.0})


def test_link_refuses_to_share_a_port():
    """Two sockets on one port split the datagrams between them, which looks
    exactly like a tracker that stopped sending. The bind must fail loudly."""
    holder = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    holder.bind(("127.0.0.1", 0))
    port = holder.getsockname()[1]
    try:
        try:
            LandmarkLink(host="127.0.0.1", port=port)
            raise AssertionError("bind should have failed")
        except OSError:
            pass
    finally:
        holder.close()


def test_shared_link_is_a_singleton():
    import landmark_link
    reset_shared()
    try:
        first = landmark_link.shared_link(port=0)
        second = landmark_link.shared_link(port=0)
        assert first is not None
        assert first is second, "the link must be one instance per process"
    finally:
        reset_shared()


def test_shared_link_readopts_instance_after_module_reload():
    """A DAT rebuild drops the module, not the bound socket.

    Simulate that: replace the process-wide registry with a fresh one while
    the old instance is still alive and still owns the port. `shared_link`
    must adopt it rather than fail with EADDRINUSE forever.
    """
    import sys

    import landmark_link
    reset_shared()
    probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    probe.bind(("127.0.0.1", 0))
    port = probe.getsockname()[1]
    probe.close()
    try:
        original = landmark_link.shared_link(port=port)
        assert original is not None

        fresh = {"link": None, "error": None, "next_retry": 0.0}
        setattr(sys, landmark_link._STATE_KEY, fresh)
        landmark_link._shared = fresh

        adopted = landmark_link.shared_link(port=port)
        assert adopted is original, "the old bound instance must be adopted"
        assert fresh["link"] is original
        assert landmark_link.shared_link_status()["error"] == ""
    finally:
        reset_shared()


def test_shared_link_reports_bind_failure_and_backs_off():
    import landmark_link
    reset_shared()
    holder = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    holder.bind(("127.0.0.1", 0))
    port = holder.getsockname()[1]
    try:
        assert landmark_link.shared_link(port=port) is None
        status = landmark_link.shared_link_status()
        assert status["error"], "the failure must be reported, not swallowed"
        assert status["active"] is False
        # and it must not hammer the bind every frame
        assert landmark_link.shared_link(port=port) is None
    finally:
        holder.close()
        reset_shared()
