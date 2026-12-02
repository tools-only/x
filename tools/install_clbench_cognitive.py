"""Install the project-owned CL-Bench system adapter into a CL-Bench checkout."""

from __future__ import annotations

import argparse
import shutil
from pathlib import Path


POKER_RECEIPT_REPLACEMENTS = (
    (
        'observation=Observation(content="Invalid state"),',
        'observation=Observation(content="Invalid state", metadata={"action_status": "rejected"}),',
    ),
    (
        'content="Action taken",\n                instance_complete=False,',
        'content="Action taken",\n                instance_complete=False,\n                metadata={"action_status": "executed"},',
    ),
    (
        '"actions for the current betting state."\n                ),\n                instance_complete=False,',
        '"actions for the current betting state."\n                ),\n                instance_complete=False,\n                metadata={"action_status": "rejected"},',
    ),
    (
        'metadata={"done": True},',
        'metadata={"done": True, "action_status": "executed"},',
    ),
    (
        'metadata=auto_result.observation.metadata,',
        'metadata={**(auto_result.observation.metadata or {}), "action_status": "executed"},',
    ),
    (
        'content=observation_content,\n                instance_complete=True,',
        'content=observation_content,\n                instance_complete=True,\n                metadata={"action_status": "executed"},',
    ),
)

SPECTRUM_RECEIPT_REPLACEMENTS = (
    (
        'return self._advance(obs_text, instance_outcome)\n\n    def _render_feedback',
        'return self._advance(obs_text, instance_outcome, action_status="executed")\n\n    def _render_feedback',
    ),
    (
        'def _advance(\n        self, obs_text: str, instance_outcome: InstanceOutcome\n    ) -> TaskStepResult:',
        'def _advance(\n        self, obs_text: str, instance_outcome: InstanceOutcome, action_status: str = "unknown"\n    ) -> TaskStepResult:',
    ),
    (
        'content=obs_text + "\\n\\nAll scans completed!",\n                    instance_complete=True,',
        'content=obs_text + "\\n\\nAll scans completed!",\n                    instance_complete=True,\n                    metadata={"action_status": action_status},',
    ),
    (
        'content=obs_text,\n                instance_complete=True,',
        'content=obs_text,\n                instance_complete=True,\n                metadata={"action_status": action_status},',
    ),
)


def install_poker_receipts(root: Path) -> None:
    """Expose the task's authoritative action outcome through public observations."""
    task = root / "src" / "tasks" / "exploitable_poker" / "task.py"
    if not task.is_file():
        return
    original = task.read_text(encoding="utf-8")
    updated = original
    for before, after in POKER_RECEIPT_REPLACEMENTS:
        if updated.count(after) == 1:
            continue
        if updated.count(before) != 1:
            raise ValueError(f"unexpected poker task shape; receipt patch not installed: {before[:60]}")
        updated = updated.replace(before, after, 1)
    if updated != original:
        task.write_text(updated, encoding="utf-8")


def install_spectrum_receipts(root: Path) -> None:
    """Mark completed scan reports without treating timeout as an executed action."""
    task = root / "src" / "tasks" / "blind_spectrum_monitoring" / "task.py"
    if not task.is_file():
        return
    original = task.read_text(encoding="utf-8")
    updated = original
    for before, after in SPECTRUM_RECEIPT_REPLACEMENTS:
        if updated.count(after) == 1:
            continue
        if updated.count(before) != 1:
            raise ValueError(f"unexpected spectrum task shape; receipt patch not installed: {before[:60]}")
        updated = updated.replace(before, after, 1)
    if updated != original:
        task.write_text(updated, encoding="utf-8")


def install(clbench_root: Path, *, force: bool = False) -> Path:
    root = clbench_root.resolve()
    systems = root / "src" / "systems"
    if not (root / "src" / "interface.py").is_file() or not (root / "src" / "registry.py").is_file():
        raise ValueError(f"not a CL-Bench checkout: {root}")
    if not systems.is_dir():
        raise ValueError(f"CL-Bench system registry directory is missing: {systems}")
    target = systems / "qwen_cognitive"
    if target.exists() and not force:
        raise FileExistsError(f"refusing to overwrite existing system package: {target}")
    install_poker_receipts(root)
    install_spectrum_receipts(root)
    if target.exists():
        shutil.rmtree(target)
    source = Path(__file__).resolve().parents[1] / "integrations" / "continual_learning_bench" / "qwen_cognitive"
    shutil.copytree(source, target, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    return target


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--clbench-root", type=Path, required=True)
    parser.add_argument("--force", action="store_true", help="overwrite an existing qwen_cognitive system package")
    args = parser.parse_args()
    target = install(args.clbench_root, force=args.force)
    print(f"Installed qwen_cognitive system at {target}")
    print("Also install this project into the CL-Bench environment: uv pip install -e <autoresearch_pi_project>")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
