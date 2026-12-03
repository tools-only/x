"""Public task material and complete, bounded trajectory rows."""
import json
from pathlib import Path
import tempfile
import unittest

from integrations.frontier_engineering.context import compact_history, prepare_task_context


class FrontierContextTest(unittest.TestCase):
    def test_canonical_paths_translations_and_constraints_are_deduplicated(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            primary = root / "Task.md"
            primary.write_text("# Task\n## Goal\nImprove a public score.\n## Submission contract\nReturn a mapping.\n## Constraints\nKeep the result deterministic.", encoding="utf-8")
            (root / "Task_zh-CN.md").write_text("TRANSLATION_COPY", encoding="utf-8")
            (root / "README.md").write_text("UNIQUE_REFERENCE", encoding="utf-8")
            (root / "README.zh.md").write_text("SECOND_TRANSLATION", encoding="utf-8")
            (root / "only_fr.md").write_text("ONLY_AVAILABLE_LANGUAGE", encoding="utf-8")
            (root / "constraints.txt").write_text("LIMIT_FROM_SPEC", encoding="utf-8")
            full, review, sources = prepare_task_context(primary,
                list(root.iterdir()) + [root / "." / "Task.md"], "LIMIT_FROM_SPEC")
            self.assertEqual(full.count("## Submission contract"), 1)
            self.assertEqual(full.count("LIMIT_FROM_SPEC"), 1)
            self.assertNotIn("TRANSLATION", full)
            self.assertIn("UNIQUE_REFERENCE", full)
            self.assertIn("ONLY_AVAILABLE_LANGUAGE", full)
            self.assertIn("Keep the result deterministic", review)
            self.assertLessEqual(len(review), 3000)
            self.assertIn("read_context", review)
            self.assertEqual(sources["task/README.md"], "UNIQUE_REFERENCE")
            self.assertEqual(sources["task/README.zh.md"], "SECOND_TRANSLATION")

    def test_review_header_is_bounded_and_full_public_material_is_recoverable(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            primary = root / "Task.md"
            text = "# Task\n## Background\n" + "context " * 2000 + "\n## Submission contract\nRETURN_INTERFACE\n## Constraints\nIMPORTANT_LIMIT\n" + "constraint " * 800
            primary.write_text(text, encoding="utf-8")
            full, review, sources = prepare_task_context(primary, [], "")
            self.assertIn("RETURN_INTERFACE", review)
            self.assertIn("IMPORTANT_LIMIT", review)
            self.assertLessEqual(len(review), 3000)
            self.assertEqual(sources["task/Task.md"], text)
            self.assertIn("RETURN_INTERFACE", full)

    def test_history_keeps_complete_rows_and_public_counterevidence(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "history.jsonl"
            rows = [
                {"iteration": 0, "candidate": "/long/path/candidate_000.py", "valid": True,
                 "score": 1, "best_score": 1, "metrics": {"public_measure": 17.25}, "improved": True,
                 "usage": {"giant": "x" * 20000}, "components_shown": ["irrelevant"]},
                {"kind": "harness_evolution", "after_iteration": 0, "round": 1, "review_id": "review-1",
                 "applied": [{"kind": "memory", "name": "rule", "version": 1}], "settlement": {"large": "x" * 20000}},
                {"iteration": 1, "candidate": "/long/path/candidate_001.py", "valid": False,
                 "score": None, "metrics": {}, "decision": "d" * 600, "validation_diagnostic": "counterexample"},
                {"iteration": 2, "candidate": "/long/path/candidate_002.py", "valid": True,
                 "score": 2, "metrics": {"public_measure": 19}, "improved": True},
            ]
            path.write_text("\n".join(json.dumps(row) for row in rows) + "\n", encoding="utf-8")
            rendered = compact_history(path, latest_iteration=2)
            decoded = [json.loads(line) for line in rendered.splitlines()]
            self.assertEqual(len(decoded), 4)
            self.assertIn("counterexample", rendered)
            self.assertIn("17.25", rendered)
            self.assertNotIn("usage", rendered)
            self.assertNotIn("/long/path", rendered)
            self.assertNotIn("components_shown", rendered)
            self.assertEqual(decoded[1]["applied"][0]["version"], 1)
            self.assertLessEqual(len(decoded[2]["decision"]), 200)
            bounded = compact_history(path, latest_iteration=2, max_chars=450)
            self.assertLessEqual(len(bounded), 450)
            self.assertTrue(all(isinstance(json.loads(line), dict) for line in bounded.splitlines()))
            self.assertIn('"iter": 2', bounded)

    def test_history_preserves_early_best_and_recent_failure_under_budget(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "history.jsonl"
            rows = [{"iteration": i, "candidate": f"candidate_{i}.py", "valid": i != 18,
                     "score": 100 if i == 1 else i, "best_score": 100,
                     "improved": i in (0, 1), "metrics": {}, "decision": "x" * 200}
                    for i in range(20)]
            path.write_text("\n".join(json.dumps(row) for row in rows), encoding="utf-8")
            rendered = compact_history(path, max_chars=1600)
            selected = {row["iter"] for row in map(json.loads, rendered.splitlines())}
            self.assertTrue({0, 1, 18, 19}.issubset(selected))
            self.assertLessEqual(len(rendered), 1600)


if __name__ == "__main__":
    unittest.main()
