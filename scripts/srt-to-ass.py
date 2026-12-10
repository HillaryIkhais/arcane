#!/usr/bin/env python3
"""
srt-to-ass.py — convert a generated SRT into an ASS file with explicit
presentation geometry.

Why this exists: libass guesses the video's PlayRes when it burns a plain
SRT, which makes the caption font huge and drops the text into the middle of
the frame, where it covers the product. An ASS file carries its own PlayRes
and style, so the caption lands exactly where we want it: bottom-centre,
readable, and never obscuring the thing the video is about.

Usage:
    python3 srt-to-ass.py input.srt output.ass [--width 1920] [--height 1080]
"""

import argparse
import re
import sys

TIME_RE = re.compile(
    r"(\d+):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d+):(\d{2}):(\d{2})[,.](\d{1,3})"
)


def to_ass_time(h, m, s, ms):
    ms = ms.ljust(3, "0")
    return f"{int(h)}:{int(m):02d}:{int(s):02d}.{ms}"


def parse_srt(text):
    blocks = []
    for raw in re.split(r"\n\s*\n", text.strip()):
        lines = [ln for ln in raw.splitlines() if ln.strip() != ""]
        if len(lines) < 2:
            continue
        # Drop an optional numeric index line.
        if lines[0].strip().isdigit():
            lines = lines[1:]
        if not lines:
            continue
        m = TIME_RE.search(lines[0])
        if not m:
            continue
        start = to_ass_time(*m.group(1, 2, 3, 4))
        end = to_ass_time(*m.group(5, 6, 7, 8))
        body = "\n".join(lines[1:])
        blocks.append((start, end, body))
    return blocks


def escape(text):
    # Braces are ASS override codes; a literal brace must be escaped.
    text = text.replace("{", "（").replace("}", "）")
    text = text.replace("\\", "＼")
    text = text.replace("\n", "\\N")
    return text


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("srt")
    ap.add_argument("ass")
    ap.add_argument("--width", type=int, default=1920)
    ap.add_argument("--height", type=int, default=1080)
    ap.add_argument("--fontsize", type=int, default=40)
    ap.add_argument("--margin-v", type=int, default=64)
    args = ap.parse_args()

    with open(args.srt, encoding="utf-8") as f:
        blocks = parse_srt(f.read())

    if not blocks:
        print("srt-to-ass: no caption cues found", file=sys.stderr)
        return 1

    header = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {args.width}
PlayResY: {args.height}
WrapStyle: 0
ScaledBorderAndShadow: yes
YCbCr Matrix: TV.709

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Caption,Arial,{args.fontsize},&H00FFFFFF,&H000000FF,&H00101010,&HA0000000,0,0,0,0,100,100,0,0,3,2,0,2,80,80,{args.margin_v},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""

    lines = [header]
    for start, end, body in blocks:
        lines.append(f"Dialogue: 0,{start},{end},Caption,,0,0,0,,{escape(body)}")

    with open(args.ass, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")

    print(f"srt-to-ass: wrote {len(blocks)} cues to {args.ass}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
