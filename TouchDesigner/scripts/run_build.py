"""Wrapper to run build_arcane.py inside TDMCP with correct paths.
Reads build_arcane.py source, patches CALIBRATION_PATH, strips the
if __name__ block, execs in TD context, then calls build(project)."""
import os

SCRIPTS_DIR = r"/Users/ikhaisoshuare/Downloads/HOBBY/TouchDesigner/scripts"
CALIBRATION_PATH = r"/Users/ikhaisoshuare/Downloads/HOBBY/TouchDesigner/object_calibration.json"

# Read source
with open(os.path.join(SCRIPTS_DIR, "build_arcane.py"), "r") as f:
    source = f.read()

# Patch calibration path to absolute
old = 'CALIBRATION_PATH = os.path.join(os.path.dirname(HERE), "object_calibration.json")'
new = 'CALIBRATION_PATH = "%s"' % CALIBRATION_PATH
source = source.replace(old, new)

# Patch FRAME_DRIVER_PATH to absolute
old2 = 'FRAME_DRIVER_PATH = os.path.join(HERE, "frame_driver.py")'
new2 = 'FRAME_DRIVER_PATH = "%s"' % os.path.join(SCRIPTS_DIR, "frame_driver.py")
source = source.replace(old2, new2)

# Patch ASSETS_DIR to absolute
old3 = 'ASSETS_DIR = os.path.join(os.path.dirname(HERE), "assets")'
new3 = 'ASSETS_DIR = "%s"' % os.path.join(os.path.dirname(SCRIPTS_DIR), "assets")
source = source.replace(old3, new3)

# Strip the if __name__ == "__main__" auto-build block
main_block = '\nif __name__ == "__main__":\n    build()'
if main_block in source:
    source = source.replace(main_block, "")

# Exec in current namespace so TD builtins (op, project, etc.) are visible
exec(compile(source, "build_arcane.py", "exec"))

# Call build with explicit project (root COMP)
build(root)
