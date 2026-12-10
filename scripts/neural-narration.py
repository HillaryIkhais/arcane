#!/usr/bin/env python3
"""
neural-narration.py — local neural voiceover for the demo videos.

Replaces the espeak-ng narration in the record-verified-demo pipeline with
Kokoro-82M (ONNX, CPU) and mixes it UNDER a quiet music bed, so the voice is
what the listener focuses on.

Inputs (produced by the driver):
  <recording>/lines.json    — [{ "text": "..." }, ...] one line per scene
  <recording>/timeline.json — [{ "atMs", "endMs", "say" }, ...]

Outputs:
  <recording>/narration.<tag>.m4a   — voice, timed to the scene timeline
  <recording>/captions.<tag>.srt    — captions timed to the actual voice
  <recording>/music-bed.m4a         — the ducked music bed (optional)

Usage:
  python neural-narration.py <recording-dir> [--voice bf_emma] [--speed 1.0]
                              [--music <file.mp3>] [--music-db -22]
"""
import argparse
import json
import os
import shutil
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kokoro_tts  # noqa: E402

FFMPEG = os.environ.get("FFMPEG_BIN") or shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
FFPROBE = shutil.which("ffprobe") or "/opt/homebrew/bin/ffprobe"


def run(cmd):
    return subprocess.run(cmd, check=True, text=True, capture_output=True)


def duration(path):
    out = run([FFPROBE, "-v", "error", "-show_entries", "format=duration",
               "-of", "default=nw=1:nk=1", path]).stdout.strip()
    return float(out)


def srt_time(ms):
    h, rem = divmod(int(ms), 3600000)
    m, rem = divmod(rem, 60000)
    s, ms = divmod(rem, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def write_srt(path, cues):
    with open(path, "w", encoding="utf-8") as fh:
        for i, (start, end, text) in enumerate(cues, 1):
            fh.write(f"{i}\n{srt_time(start)} --> {srt_time(end)}\n{text}\n\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("recording_dir")
    ap.add_argument("--voice", default="bf_emma")
    ap.add_argument("--speed", type=float, default=1.0)
    ap.add_argument("--music", help="music bed to duck under the voice")
    ap.add_argument("--music-db", type=float, default=-24.0)
    ap.add_argument("--tag", default="en")
    ap.add_argument("--clip-dir", help="reuse already-rendered voice clips")
    args = ap.parse_args()

    root = os.path.abspath(args.recording_dir)
    with open(os.path.join(root, "lines.json"), encoding="utf-8") as fh:
        lines = json.load(fh)
    with open(os.path.join(root, "timeline.json"), encoding="utf-8") as fh:
        timeline = json.load(fh)["timeline"]

    texts = []
    for i, sc in enumerate(timeline):
        say = (sc.get("say") or "").strip()
        if not say and i < len(lines):
            say = (lines[i].get("text") or "").strip()
        texts.append(say)

    clip_dir = args.clip_dir or os.path.join(root, f".voice-{args.voice}")
    os.makedirs(clip_dir, exist_ok=True)

    # 1. Render each line with the neural voice (cached across runs).
    clips = []
    for i, text in enumerate(texts):
        if not text:
            clips.append(None)
            continue
        path = os.path.join(clip_dir, f"line-{i:03d}.wav")
        if not os.path.exists(path):
            audio, sr = kokoro_tts.synthesize(text, args.voice, args.speed, seed=i)
            import soundfile as sf

            sf.write(path, audio, sr)
        clips.append((path, duration(path)))

    # 2. Lay the clips on the scene timeline.
    total_ms = timeline[-1]["endMs"] if timeline else 0
    total_s = max(total_ms / 1000.0, 1.0)

    voice = os.path.join(root, f"voice-{args.tag}.wav")
    # A small lead-in so the first line does not start clipped.
    lead = 0.35
    pieces = []
    cues = []
    starts = {}
    prev_end = 0.0
    for i, sc in enumerate(timeline):
        if not clips[i]:
            continue
        path, dur = clips[i]
        start = sc["atMs"] / 1000.0 + lead
        # Never let one utterance start while the previous is still speaking:
        # push it to the end of the previous line plus a short breath.
        if start < prev_end + 0.25:
            start = prev_end + 0.25
        end = start + dur
        starts[i] = start
        pieces.append((start, path))
        # Captions hold for the whole utterance (plus a short tail) so the
        # text stays readable while the voice is speaking.
        cues.append((int(start * 1000), int((end + 0.35) * 1000), texts[i]))
        prev_end = end

    # Build the voice track with adelay per clip, then mix down.
    args_list = []
    for start, path in pieces:
        delay_ms = int(round(start * 1000))
        args_list += ["-i", path]
    if not args_list:
        raise SystemExit("no narration lines to render")

    filt = []
    for i, (start, path) in enumerate(pieces):
        delay_ms = int(round(start * 1000))
        filt.append(f"[{i}:a]adelay={delay_ms}|{delay_ms},apad=whole_dur={total_s + 2}[v{i}]")
    mix_labels = "".join(f"[v{i}]" for i in range(len(pieces)))
    filt.append(f"{mix_labels}amix=inputs={len(pieces)}:duration=longest:normalize=0[mix]")
    # Gentle normalisation to a broadcast-friendly voice level.
    filt.append("[mix]loudnorm=I=-16:TP=-1.5:LRA=11[out]")

    cmd = [FFMPEG, "-y", "-loglevel", "error", *args_list,
           "-filter_complex", ";".join(filt), "-map", "[out]",
           "-ar", "48000", "-ac", "1", voice]
    run(cmd)

    # 3. The music bed, ducked far under the voice.
    narration_out = os.path.join(root, f"narration.{args.tag}.m4a")
    if args.music and os.path.exists(args.music):
        music_out = os.path.join(root, f"music-bed.{args.tag}.m4a")
        music_db = args.music_db
        run([FFMPEG, "-y", "-loglevel", "error", "-i", args.music,
             "-filter:a", f"volume={music_db}dB,atrim=0:{total_s + 2},apad=whole_dur={total_s + 2}",
             "-ar", "48000", "-ac", "1", music_out])
        run([FFMPEG, "-y", "-loglevel", "error", "-i", voice, "-i", music_out,
             "-filter_complex", "[0:a]volume=1.0[vo];[1:a]volume=1.0[mu];"
                               "[vo][mu]amix=inputs=2:duration=first:normalize=0[out]",
             "-map", "[out]", "-ar", "48000", "-ac", "1", "-c:a", "aac", "-b:a", "128k",
             narration_out])
        print(f"music bed mixed at {music_db} dB under the voice")
    else:
        shutil.copyfile(voice, narration_out.replace(".m4a", ".m4a"))
        run([FFMPEG, "-y", "-loglevel", "error", "-i", voice, "-ar", "48000", "-ac", "1",
             "-c:a", "aac", "-b:a", "128k", narration_out])

    write_srt(os.path.join(root, f"captions.{args.tag}.srt"), cues)

    report = {
        "voice": args.voice,
        "speed": args.speed,
        "engine": "kokoro-82m-onnx (local, CPU)",
        "musicBedDb": args.music_db if args.music else None,
        "clips": [
            {"index": i, "text": texts[i],
             "duration": round(clips[i][1], 3) if clips[i] else 0,
             "startSec": round(starts[i], 3) if i in starts else None,
             "endSec": round(starts[i] + clips[i][1], 3) if (i in starts and clips[i]) else None}
            for i in range(len(texts))
        ],
        "voiceTrack": voice,
        "narration": narration_out,
        "captions": os.path.join(root, f"captions.{args.tag}.srt"),
        "totalDurationSec": round(total_s, 2),
    }
    with open(os.path.join(root, f"narration-{args.tag}.json"), "w", encoding="utf-8") as fh:
        json.dump(report, fh, indent=2)

    for i, c in enumerate(report["clips"]):
        if c["startSec"] is None:
            continue
        print(f"{i}\t{c['startSec']:6.1f}s -> {c['endSec']:6.1f}s\t{c['duration']:.2f}s\t{c['text'][:56]}")
    print(f"voice track: {voice} ({duration(voice):.2f}s)")
    print(f"narration:   {narration_out}")
    print(f"captions:    {report['captions']}")


if __name__ == "__main__":
    sys.exit(main())
