import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url)));
const CODE_EXTS = new Set([".ts", ".js", ".mjs", ".py"]);
const IGNORE_DIRS = new Set(["node_modules", "__pycache__", ".git", "runs"]);

function walkFiles(dir) {
  const results = [];
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (entry.isFile() && CODE_EXTS.has(extname(entry.name))) {
      results.push(full);
    }
  }
  return results;
}

function scanLines(filePath, patterns) {
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const { label, regex } of patterns) {
      if (regex.test(line)) {
        hits.push(`${relative(ROOT, filePath).replaceAll("\\", "/")}:${i + 1}: ${label} (${line.trim()})`);
      }
    }
  }
  return hits;
}

const violations = [];

// 1. packages/cognitive-harness must never import or reference demo/ or integrations/
const coreFiles = walkFiles(join(ROOT, "packages", "cognitive-harness"));
for (const file of coreFiles) {
  violations.push(
    ...scanLines(file, [
      { label: "core references demo/", regex: /['"`][^'"`]*\bdemo\// },
      { label: "core references integrations/", regex: /['"`][^'"`]*\bintegrations\// },
      ...(relative(ROOT, file).replaceAll("\\", "/").includes("/src/kernel/") ? [{ label: "domain-specific kernel contract",
        regex: /\b(?:frontier_engineering|continual_learning_bench|CLBENCH|Frontier|candidate_code|failed_candidate_code|public_metrics|evaluated_history|parentSelection|editMode|pairedRatioDelta|relative_score|best_score|candidate_ids)\b/ }] : []),
    ]),
  );
}

// 2. integrations/<domain> must not import demo/ or cross-import another integrations/<other_domain>
const integrationsDir = join(ROOT, "integrations");
const domains = existsSync(integrationsDir)
  ? readdirSync(integrationsDir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name)
  : [];

for (const domain of domains) {
  const otherDomains = domains.filter(d => d !== domain);
  const patterns = [{ label: `integration/${domain} references demo/`, regex: /['"`][^'"`]*\bdemo\// }];
  for (const other of otherDomains) {
    patterns.push({
      label: `integration/${domain} cross-imports integrations/${other}/`,
      regex: new RegExp(`['"\`][^'"\`]*\\bintegrations/${other}/`),
    });
  }
  if (["continual_learning_bench", "frontier_engineering"].includes(domain)) patterns.push(
    { label: "integration bypasses kernel runtime", regex: /(?:import|export).*['"][^'"]*(?:arc_layered_components|domain_trial|domain_policy|evolution_session|layered_orchestration_(?:compiler|evaluator|coordinator)|kernel\/(?:trial_controller|evolution_gate|policy_engine))\.[tj]s['"]/ },
    { label: "integration implements component lifecycle", regex: /\.(?:recordLineage|updateLineageVerdict|reflect|markStatus)\s*\(/ },
  );
  for (const file of walkFiles(join(integrationsDir, domain))) {
    violations.push(...scanLines(file, patterns));
  }
}

// 3. Single-source-of-truth files must live in packages/cognitive-harness/src/ and not be duplicated in demo/
const singleSourceFiles = [
  "layered_orchestration_abi.d.ts",
  "pi_task_python_kernel.py",
  "pi_task_python_runtime.py",
];
for (const name of singleSourceFiles) {
  const coreCopy = join(ROOT, "packages", "cognitive-harness", "src", name);
  const demoCopy = join(ROOT, "demo", name);
  if (!existsSync(coreCopy)) {
    violations.push(`missing canonical core file: packages/cognitive-harness/src/${name}`);
  }
  if (existsSync(demoCopy)) {
    violations.push(`duplicate non-TS file remains in demo/: demo/${name}`);
  }
}

if (violations.length > 0) {
  console.error("Core boundary violations detected:\n" + violations.map(v => `- ${v}`).join("\n"));
  process.exit(1);
}

console.log(
  `Boundary check passed: ${coreFiles.length} core files, ${domains.length} integrations (${domains.join(", ")}), ${singleSourceFiles.length} single-source artifacts verified.`,
);
