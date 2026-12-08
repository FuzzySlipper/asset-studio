"""Run an existing Blender batch tool and exit after its durable output is flushed."""

import os
from pathlib import Path
import runpy
import sys

args = sys.argv[sys.argv.index("--") + 1 :]
program = Path(args[0]).resolve()
sys.argv = [str(program), "--"] + args[1:]
try:
    runpy.run_path(str(program), run_name="__main__")
except BaseException:
    import traceback

    traceback.print_exc()
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(1)
sys.stdout.flush()
sys.stderr.flush()
os._exit(0)
