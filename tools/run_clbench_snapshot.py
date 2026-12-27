"""Run official CL-Bench with this source snapshot's process-local adapter."""
from pathlib import Path
import importlib.util
import runpy
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(Path.cwd()))
spec = importlib.util.spec_from_file_location("step1_snapshot_adapter", ROOT / "integrations/continual_learning_bench/qwen_cognitive/system.py")
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)
if __name__ == "__main__":
    runpy.run_module("src.cli", run_name="__main__")
