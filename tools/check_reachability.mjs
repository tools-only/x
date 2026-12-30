/**
 * Reports which files under packages/cognitive-harness/src no entry point reaches.
 *
 * Two things make a naive grep lie here, and both cost a wrong deletion:
 *   - `import type` is erased at runtime. Counting those edges made 75 of 78 source
 *     files look reachable, because frontier_adapter.ts pulls one type from host_serve.
 *   - demo/ (189 files) and host_serve are live consumers. host_serve is spawned by
 *     integrations/frontier_engineering/algorithm.py through runtime.ts. "Off the Pi
 *     main path" is not "unreachable".
 *
 * Usage: node tools/check_reachability.mjs [repoRoot]
 */
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { resolve, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url)));
const SCAN = ["packages/cognitive-harness/src", "integrations", "tools", "demo", "tests"];
const EXTS = [".ts", ".mjs", ".js", ".py"];
const SKIP_DIRS = new Set(["node_modules", "__pycache__", ".git", "runs", "tmp", ".claude"]);

const ENTRIES = [
  "packages/cognitive-harness/src/kernel/host_pi.ts",
  "integrations/frontier_engineering/pi_extension.ts",
  "integrations/continual_learning_bench/extension.ts",
  "packages/cognitive-harness/src/kernel/host_serve.ts",
  "packages/cognitive-harness/src/harness_host.ts",
];

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (EXTS.some(x => e.name.endsWith(x))) out.push(full);
  }
  return out;
}

const norm = p => relative(ROOT, p).replaceAll("\\", "/");
const allFiles = SCAN.flatMap(s => walk(join(ROOT, s)));

const SPEC_RES = [
  /(?:^|[^\w])(?:import|export)\s+(?:[\w*{}\s,$]*?\s+from\s+)?["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /new\s+URL\s*\(\s*["']([^"']+)["']/g,
  /readFileSync\s*\(\s*[^)]*?["']([^"']+\.py)["']/g,
];

const stripTypeOnly = src => src
  .replace(/(?:^|\n)[ \t]*(?:import|export)[ \t]+type[\s\S]*?from[ \t]*["'][^"']+["'][ \t]*;?/g, "\n")
  .replace(/import\s*\(\s*["'][^"']+["']\s*\)\s*\./g, " ");

function specsIn(src) {
  const specs = new Set();
  for (const re of SPEC_RES) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(src)) !== null) specs.add(m[1]);
  }
  return specs;
}

function resolveSpecs(file, specs) {
  const out = [];
  for (const spec of specs) {
    if (!spec.startsWith(".")) continue;
    const base = resolve(dirname(file), spec);
    for (const cand of [base, base + ".ts", base + ".mjs", base + ".js", base + ".py",
                        base.replace(/\.js$/, ".ts"), join(base, "index.ts")]) {
      if (existsSync(cand) && statSync(cand).isFile()) { out.push(cand); break; }
    }
  }
  return out;
}

const cache = new Map();
function edges(file) {
  if (!cache.has(file)) {
    let src = "";
    try { src = readFileSync(file, "utf8"); } catch { /* unreadable */ }
    const runtime = resolveSpecs(file, specsIn(stripTypeOnly(src)));
    const all = resolveSpecs(file, specsIn(src));
    const runtimeKeys = new Set(runtime.map(norm));
    cache.set(file, { runtime, typeOnly: all.filter(d => !runtimeKeys.has(norm(d))) });
  }
  return cache.get(file);
}

const reachable = new Set();
const stack = ENTRIES.map(p => join(ROOT, p)).filter(existsSync);
while (stack.length) {
  const f = stack.pop();
  const k = norm(f);
  if (reachable.has(k)) continue;
  reachable.add(k);
  for (const d of edges(f).runtime) stack.push(d);
}

const importers = new Map();
for (const f of allFiles) {
  const { runtime, typeOnly } = edges(f);
  for (const d of runtime) {
    const k = norm(d);
    if (!importers.has(k)) importers.set(k, { runtime: [], type: [] });
    importers.get(k).runtime.push(norm(f));
  }
  for (const d of typeOnly) {
    const k = norm(d);
    if (!importers.has(k)) importers.set(k, { runtime: [], type: [] });
    importers.get(k).type.push(norm(f));
  }
}

const orphans = [];
for (const f of allFiles.map(norm).filter(f => f.startsWith("packages/cognitive-harness/src/"))) {
  if (reachable.has(f)) continue;
  const imp = importers.get(f) ?? { runtime: [], type: [] };
  const prod = imp.runtime.filter(x => !x.startsWith("tests/"));
  if (prod.length === 0 && imp.type.length === 0) orphans.push({ f, tests: imp.runtime.length });
}

if (orphans.length > 0) {
  console.error(`Unreachable source files (no entry point, no importer, no type reference):`);
  for (const o of orphans) console.error(`- ${o.f}${o.tests ? `  (only ${o.tests} test importer(s))` : ""}`);
  console.error(`\nEither wire them to an entry point or delete them with their tests.`);
  process.exit(1);
}

console.log(`Reachability check passed: ${reachable.size} files reachable from ${ENTRIES.length} entry points, 0 orphaned source files.`);
