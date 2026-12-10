#!/usr/bin/env python3
"""Execute a Python file inside the running TouchDesigner (no relaunch).

    python3 TouchDesigner/tools/td_exec.py <file.py>

Uses the same TDMCP bridge as tests/test_in_td.py. Prints the JSON that the
script writes to its result file, if it declares one, plus any stdout.
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "tests"))

from test_in_td import Bridge  # noqa: E402


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    src = open(sys.argv[1], encoding="utf-8").read()
    b = Bridge()
    b.start()
    res = b.rpc("tools/call", {"name": "execute_code",
                               "arguments": {"code": src}})
    text = str(res)
    print(text[-4000:])
    return 0


if __name__ == "__main__":
    sys.exit(main())
