#!/usr/bin/env python3
"""ARCANE hand tracker — camera -> MediaPipe -> UDP to TouchDesigner.

Run this in a terminal while TouchDesigner has ARCANE.toe open:

    /opt/anaconda3/bin/python3 TouchDesigner/scripts/hand_tracker.py

It owns nothing but the camera. Every gesture rule, threshold and timing
band stays in TouchDesigner (runtime_driver.py), so the thing you are
watching on screen is the same code the 74 unit tests cover — this process
only supplies 21 raw landmarks per hand, at detector rate, and gets out of
the way.

Hand assignment
    --primary left   your LEFT hand summons / moves / exits   (default)
    --primary right  your RIGHT hand does

The physical hand you choose is reported as role "left" to TD, which is the
role the driver wires to primary_exit; the other hand becomes the secondary
(open = dissolve, fist = next object).

Mirroring
    The image is flipped before detection by default so that moving your hand
    right moves things right, the way a mirror would. MediaPipe's handedness
    label is trained against a particular convention and is easy to get
    backwards across versions — if raising your LEFT hand lights up the
    secondary role instead, rerun with --fix-handedness.

Requires mediapipe >= 1.0 (Tasks API) and the hand_landmarker model at
TouchDesigner/models/hand_landmarker.task.
"""
import argparse
import os
import struct
import sys
import time

import numpy as np

DEFAULT_PORT = 7100
HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_MODEL = os.path.join(os.path.dirname(HERE), "models",
                             "hand_landmarker.task")


def parse_args(argv=None):
    p = argparse.ArgumentParser(description="ARCANE camera hand tracker")
    p.add_argument("--camera", type=int, default=0,
                   help="webcam index (default 0)")
    p.add_argument("--host", default="127.0.0.1", help="TD host")
    p.add_argument("--port", type=int, default=DEFAULT_PORT,
                   help="UDP port TD listens on (default %d)" % DEFAULT_PORT)
    p.add_argument("--primary", choices=("left", "right"), default="left",
                   help="which of your hands is the controller")
    p.add_argument("--fix-handedness", action="store_true",
                   help="swap MediaPipe's Left/Right labels")
    p.add_argument("--no-mirror", action="store_true",
                   help="do not flip the image horizontally")
    p.add_argument("--fps", type=float, default=30.0,
                   help="detector rate to report to TD (default 30)")
    p.add_argument("--width", type=int, default=640)
    p.add_argument("--height", type=int, default=480)
    p.add_argument("--min-detection", type=float, default=0.5)
    p.add_argument("--min-tracking", type=float, default=0.5)
    p.add_argument("--max-hands", type=int, default=2)
    p.add_argument("--model", default=DEFAULT_MODEL,
                   help="path to hand_landmarker.task")
    p.add_argument("--show", action="store_true",
                   help="open a small window showing what the camera sees")
    p.add_argument("--duration", type=float, default=0.0,
                   help="stop after N seconds (0 = run until interrupted)")
    p.add_argument("--parent-pid", type=int, default=0,
                   help="exit when this process is no longer our parent "
                        "(used when TouchDesigner launches the tracker)")
    p.add_argument("--shm", default="",
                   help="read frames from this shared-memory ring instead of "
                        "opening a camera (TouchDesigner owns the camera)")
    return p.parse_args(argv)


def role_for(label, primary, fix_handedness):
    """MediaPipe handedness label -> ARCANE role ('left' = primary)."""
    hand = str(label).strip().lower()
    if fix_handedness:
        hand = "right" if hand == "left" else "left"
    if hand not in ("left", "right"):
        return None
    return "left" if hand == primary else "right"


def build_detector(args):
    """HandLandmarker in VIDEO mode (Tasks API — mp.solutions is gone in 1.x)."""
    from mediapipe.tasks import python as mp_python
    from mediapipe.tasks.python import vision

    if not os.path.isfile(args.model):
        raise FileNotFoundError(
            "model not found: %s\nDownload it once with:\n  curl -L -o %s "
            "https://storage.googleapis.com/mediapipe-models/hand_landmarker/"
            "hand_landmarker/float16/1/hand_landmarker.task"
            % (args.model, args.model))

    options = vision.HandLandmarkerOptions(
        base_options=mp_python.BaseOptions(model_asset_path=args.model),
        running_mode=vision.RunningMode.VIDEO,
        num_hands=args.max_hands,
        min_hand_detection_confidence=args.min_detection,
        min_tracking_confidence=args.min_tracking,
    )
    return vision.HandLandmarker.create_from_options(options)


def main(argv=None):
    args = parse_args(argv)

    try:
        import cv2
    except ImportError:
        print("opencv-python is required: /opt/anaconda3/bin/python3 -m pip "
              "install opencv-python", file=sys.stderr)
        return 2

    try:
        import mediapipe as mp
    except ImportError:
        print("mediapipe is required: /opt/anaconda3/bin/python3 -m pip "
              "install mediapipe", file=sys.stderr)
        return 2

    from landmark_link import encode, LANDMARK_COUNT

    try:
        detector = build_detector(args)
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        return 2

    cap = None
    ring = None
    if args.shm:
        # TouchDesigner owns the camera and publishes frames here. Opening a
        # second camera client would leave one of the two with a black feed.
        import struct
        from multiprocessing import shared_memory
        # TouchDesigner creates the ring on its first frame, which can be a
        # moment after onStart launches us. Retry instead of dying.
        deadline = time.monotonic() + 8.0
        while True:
            try:
                ring = shared_memory.SharedMemory(name=args.shm, create=False)
                break
            except FileNotFoundError:
                if time.monotonic() > deadline:
                    print("shared ring %s never appeared" % args.shm,
                          file=sys.stderr)
                    return 2
                time.sleep(0.1)
        need = 32 + 640 * 360 * 3
        if ring.size < need:
            print("shared ring %s is too small (%d < %d)"
                  % (args.shm, ring.size, need), file=sys.stderr)
            return 2
        # Do NOT let the resource tracker unlink TD's ring when we exit:
        # attaching registers the name, and on shutdown Python would delete
        # the object out from under TouchDesigner.
        try:
            from multiprocessing import resource_tracker
            resource_tracker.unregister(ring._name, "shared_memory")
        except Exception:
            pass
        print("ARCANE tracker: shared ring %s -> udp %s:%d, controller = your %s hand"
              % (args.shm, args.host, args.port, args.primary))
    else:
        cap = cv2.VideoCapture(args.camera)
        if not cap.isOpened():
            print("could not open camera index %d" % args.camera,
                  file=sys.stderr)
            return 2
        cap.set(cv2.CAP_PROP_FRAME_WIDTH, args.width)
        cap.set(cv2.CAP_PROP_FRAME_HEIGHT, args.height)
        cap.set(cv2.CAP_PROP_FPS, args.fps)
        print("ARCANE tracker: camera %d -> udp %s:%d, controller = your %s hand"
              % (args.camera, args.host, args.port, args.primary))
    print("Ctrl-C to stop.")

    import socket
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)

    frame_index = 0
    started = time.monotonic()
    clock0 = started
    sent = 0
    interval = 1.0 / float(args.fps or 30.0)
    next_due = started
    last_shm_at = time.monotonic()
    ring_state = {"last": -1, "warned": False}

    def read_ring():
        """Newest complete frame in the ring, or None when nothing is new."""
        slot_bytes = ring.size // 2
        frame_bytes = 640 * 360 * 3
        best, best_off = -1, -1
        for slot in range(2):
            off = slot * slot_bytes
            if bytes(ring.buf[off:off + 4]) != b"ARC1":
                continue
            counter = struct.unpack_from("<Q", ring.buf, off + 4)[0]
            if counter > best:
                best, best_off = counter, off
        if best < 0 or best == ring_state["last"]:
            return None
        data = bytes(ring.buf[best_off + 32:best_off + 32 + frame_bytes])
        ring_state["last"] = best
        return best, data

    try:
        while True:
            # When TouchDesigner launched us it is our parent. If the project
            # is closed (or TD crashes) we are reparented to launchd and must
            # not keep the camera open with nobody listening.
            if args.parent_pid and os.getppid() != args.parent_pid:
                print("parent %d exited; stopping" % args.parent_pid,
                      file=sys.stderr)
                break

            if ring is not None:
                item = read_ring()
                if item is None:
                    if (time.monotonic() - last_shm_at > 3.0
                            and not ring_state["warned"]):
                        print("no frames from TouchDesigner yet; waiting",
                              file=sys.stderr)
                        ring_state["warned"] = True
                    time.sleep(0.002)
                    continue
                ring_state["warned"] = False
                frame_index, data = item
                last_shm_at = time.monotonic()
                rgb = np.frombuffer(data, dtype=np.uint8).reshape(360, 640, 3)
                image = None
                now = time.monotonic()
                if now < next_due:
                    time.sleep(next_due - now)
                    now = time.monotonic()
                next_due = max(next_due + interval, now - interval)
                if args.show:
                    image = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
            else:
                ok, image = cap.read()
                if not ok:
                    print("camera read failed", file=sys.stderr)
                    return 2

                # Rate-limit to the declared detector rate so TD's frame
                # column advances at a believable cadence.
                now = time.monotonic()
                if now < next_due:
                    time.sleep(next_due - now)
                    now = time.monotonic()
                next_due = max(next_due + interval, now - interval)

                if not args.no_mirror:
                    image = cv2.flip(image, 1)
                rgb = cv2.cvtColor(image, cv2.COLOR_BGR2RGB)

            rgb.flags.writeable = False
            timestamp_ms = int((now - clock0) * 1000)
            result = detector.detect_for_video(
                mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb),
                timestamp_ms)

            hands = []
            found = []
            for points_h, handedness_h in zip(result.hand_landmarks or [],
                                              result.handedness or []):
                if not handedness_h:
                    continue
                category = handedness_h[0]
                # MediaPipe's handedness assumes an unmirrored image. We flip
                # the frame for mirror-natural motion, so the label comes back
                # inverted: a physical left hand is reported as "Right". Swap
                # by default whenever we mirror, and leave the label alone when
                # `--no-mirror` is used. `--fix-handedness` still forces a swap.
                swap = args.fix_handedness or not args.no_mirror
                role = role_for(category.category_name, args.primary, swap)
                if role is None:
                    continue
                points = [(float(lm.x), float(lm.y), float(lm.z))
                          for lm in points_h]
                if len(points) != LANDMARK_COUNT:
                    continue
                hands.append({"role": role, "confidence": float(category.score),
                              "landmarks": points})
                found.append("%s->%s" % (category.category_name, role))

            # Always send, even with no hands: an empty frame is how TD learns
            # the hand left, rather than waiting for the staleness window.
            sock.sendto(encode(frame_index, hands), (args.host, args.port))
            frame_index += 1
            sent += 1

            if args.show:
                for points_h in (result.hand_landmarks or []):
                    for lm in points_h:
                        cv2.circle(image,
                                   (int(lm.x * image.shape[1]),
                                    int(lm.y * image.shape[0])),
                                   4, (0, 255, 128), -1)
                cv2.imshow("ARCANE tracker", image)
                if cv2.waitKey(1) & 0xFF == 27:      # Esc
                    break

            if sent % 30 == 1:
                print("\rframe %d  hands: %s        " %
                      (frame_index, ", ".join(found) or "none"),
                      end="", flush=True)

            if args.duration and (time.monotonic() - started) >= args.duration:
                break
    except KeyboardInterrupt:
        print()
    finally:
        detector.close()
        if cap is not None:
            cap.release()
        if ring is not None:
            try:
                ring.close()
            except OSError:
                pass
        sock.close()
        if args.show:
            cv2.destroyAllWindows()

    print("sent %d frames" % sent)
    return 0


if __name__ == "__main__":
    sys.exit(main())
