"""Pi CLI resolution and pluggable process isolation for Frontier runs.

This module is deliberately free of ``frontier_eval`` imports so it can be
exercised offline against fake CLI trees (and so ``pi_algorithm.py`` can reuse
it without pulling the host package).

Public API
----------
``PiCliInfo``
    Dataclass describing the resolved Pi CLI: ``cli_path`` (executable entry,
    typically ``dist/bundle/cli.js``), ``package_dir``, ``version`` (parsed
    semver), ``version_tuple``, ``launcher`` (``["node", str(cli_path)]`` for
    JavaScript entrypoints, ``[str(cli_path)]`` for native binaries).
``resolve_pi_cli(cfg, repo_root) -> PiCliInfo``
    Search order: ``cfg.algorithm["pi_cli"]`` (or ``FRONTIER_PI_CLI``) ->
    ``<repo_root>/node_modules/@earendil-works/pi-coding-agent`` ->
    ``npm root -g`` (env ``NPM_GLOBAL_ROOT`` honoured first; ``npm`` only runs
    on ``PATH`` when no candidate was found).  A bare package directory (the
    directory containing ``package.json``) is also accepted.  Requires
    ``version_tuple >= (0, 87, 0)``.
``pi_base_command(info, *, state_dir, extension_path, provider, model, cfg=None, ...) -> list[str]``
    Builds the subprocess argv: ``--mode rpc --provider <p> --model <m>
    --session <state_dir>/session.jsonl --no-extensions --no-skills
    --no-prompt-templates --no-context-files --extension <pi_extension.ts>``;
    adds ``--no-mcp --no-themes`` (version >= 1.0.0), ``--tools +codemode``
    (opt-in ``enable_codemode`` and version >= 1.10.0; additive, so extension
    dynamic tools stay visible), ``--thinking <level>`` when
    ``thinking``/``reasoning_effort`` is configured.  Never passes
    ``--no-builtin-tools`` or ``--no-tools`` and never a static ``--tools``
    name list.
``IsolatedCommand``
    ``argv``, ``cwd``, ``env`` (secrets stripped; only ``PI_CODING_AGENT_DIR``
    and ``FRONTIER_PI_CONFIG`` injected, plus ``PATH``/``HOME`` when
    ``inherit_home`` is enabled), ``metadata`` (``pi_version``, ``pi_cli``,
    ``isolation_mode_requested``, ``isolation_mode_effective`` + probe info),
    ``use_process_group`` (True whenever the effective mode is not ``bwrap``).
``build_isolated_command(...) -> IsolatedCommand``
    ``isolation_mode`` in ``"auto" | "bwrap" | "container" | "none"``.
    * ``bwrap``: Linux only; probes ``bwrap --die-with-parent --unshare-pid
      --ro-bind / / -- true``; builds a bind-mount sandbox (RO ``/`` + fresh
      ``/tmp``/``/dev``/``/proc``; RW ``workspace_dir`` and ``state_dir``,
      with any host ancestor of ``state_dir`` outside the allowed roots hidden
      behind an empty tmpfs; RO overlays for ``task_files_dir`` and ``.archive``,
      RW bind for ``.harness_tools`` inside the workspace; ``--chdir <workspace_dir>``;
      never ``--unshare-net`` so the local budget proxy stays reachable).
      Explicit ``bwrap`` without a working sandbox raises
      ``IsolationUnavailableError``.
    * ``container``: cwd=workspace_dir, clean env, process-group isolation
      (the caller kills the whole group on timeout).
    * ``none``: cwd=workspace_dir, clean env, no OS isolation (tests only).
    * ``auto``: ``bwrap`` when available (never on Windows), else
      ``container``.
``kill_process_group(process, ...)`` / ``terminate_process_tree(process, ...)``
    Timeout cleanup helpers: ``killpg`` on POSIX process groups, ``taskkill
    /T /F`` on Windows fallback.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import signal
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping, Sequence


PACKAGE_NAME = "@earendil-works/pi-coding-agent"
MIN_VERSION = (0, 87, 0)
MCP_FLAGS_VERSION = (1, 0, 0)
CODEMODE_VERSION = (1, 10, 0)
ISOLATION_MODES = ("auto", "bwrap", "container", "none")

#: Environment variables that must never be visible to the Pi child.  The real
#: model key stays inside the parent's ``StreamingBudgetProxy``; the child only
#: sees the local proxy base URL + a placeholder key in ``models.json``.
SECRET_ENV_VARS = frozenset({
    "OPENAI_API_KEY",
    "OPENAI_API_BASE",
    "OPENAI_BASE_URL",
    "COGNITIVE_MODEL_API_KEY",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "OPENROUTER_API_KEY",
    "DEEPSEEK_API_KEY",
    "MISTRAL_API_KEY",
    "GROQ_API_KEY",
    "XAI_API_KEY",
    "TOGETHER_API_KEY",
    "FIREWORKS_API_KEY",
    "AZURE_OPENAI_API_KEY",
    "AZURE_OPENAI_ENDPOINT",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_BEARER_TOKEN_BEDROCK",
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "HF_TOKEN",
    "HUGGING_FACE_HUB_TOKEN",
    "COHERE_API_KEY",
    "PERPLEXITY_API_KEY",
    "VOYAGE_API_KEY",
})
_SECRET_PREFIXES = ("OPENAI_", "ANTHROPIC_", "COGNITIVE_MODEL_", "GEMINI_", "AZURE_OPENAI_", "AWS_", "LITELLM_")
_SECRET_SUFFIXES = (
    "_API_KEY", "_API_TOKEN", "_AUTH_TOKEN", "_SECRET_KEY", "_SECRET",
    "_TOKEN", "_PASSWORD", "_PASSWD", "_CREDENTIAL", "_CREDENTIALS", "_PRIVATE_KEY",
)
_BLOCKED_BENCHMARK_ENV = frozenset({
    "FRONTIER_ENGINEERING_ROOT",
    "FRONTIER_EVAL_UNIFIED_SOURCE_BENCHMARK_DIR",
    "FRONTIER_EVAL_UNIFIED_BENCHMARK_DIR",
    "FRONTIER_EVAL_UNIFIED_CANDIDATE_PATH",
    "JOBSHOP_BENCHMARK_JSON",
})


def _is_blocked_benchmark_env(name: str) -> bool:
    return name.upper() in _BLOCKED_BENCHMARK_ENV

#: Allowlisted environment variables used in strict ``bwrap`` mode.
_PASSTHROUGH_ENV = frozenset({
    "PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "TMPDIR",
    "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM", "NODE_OPTIONS", "NODE_PATH",
    "SYSTEMDRIVE", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA",
    "APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOME", "USER", "USERNAME",
    "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
    "FRONTIER_EVAL_PYTHON",
    "PYTHONPATH", "VIRTUAL_ENV", "CONDA_PREFIX", "CONDA_DEFAULT_ENV",
    "LD_LIBRARY_PATH", "CPATH", "LIBRARY_PATH", "PKG_CONFIG_PATH", "CC", "CXX",
    "CUDA_VISIBLE_DEVICES", "NVIDIA_VISIBLE_DEVICES",
    "OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS",
    "NUMEXPR_NUM_THREADS", "VECLIB_MAXIMUM_THREADS", "RAYON_NUM_THREADS",
    "FRONTIER_RUN_SCOPE", "FRONTIER_CPU_QUOTA", "FRONTIER_BLAS_THREADS",
})
THREAD_CAP_ENV_VARS = (
    "OMP_NUM_THREADS",
    "OPENBLAS_NUM_THREADS",
    "MKL_NUM_THREADS",
    "NUMEXPR_NUM_THREADS",
    "VECLIB_MAXIMUM_THREADS",
    "RAYON_NUM_THREADS",
)


def _positive_int(value: Any) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)) and value > 0:
        return int(value)
    if isinstance(value, str):
        stripped = value.strip()
        if stripped.isdigit() and int(stripped) > 0:
            return int(stripped)
    return None


def build_resource_quota_env(
    *,
    cpu_quota: int | None = None,
    blas_threads: int | None = None,
    run_scope: str | None = None,
) -> dict[str, str]:
    """Return environment overrides for run scope isolation and CPU/BLAS thread caps."""
    env: dict[str, str] = {}
    if run_scope and str(run_scope).strip():
        env["FRONTIER_RUN_SCOPE"] = str(run_scope).strip()
    quota = _positive_int(cpu_quota)
    explicit_threads = _positive_int(blas_threads)
    if quota is not None:
        env["FRONTIER_CPU_QUOTA"] = str(quota)
    threads = explicit_threads if explicit_threads is not None else (
        max(1, min(4, quota)) if quota is not None else None
    )
    if threads is not None:
        env["FRONTIER_BLAS_THREADS"] = str(threads)
        for name in THREAD_CAP_ENV_VARS:
            env[name] = str(threads)
    return env
_HOME_VARS = ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "USER", "USERNAME")
_INJECTED_ENV = ("PI_CODING_AGENT_DIR", "FRONTIER_PI_CONFIG")

_BWRAP_PROBE_ARGS = ("--die-with-parent", "--unshare-pid", "--ro-bind", "/", "/", "--", "true")


class PiCliError(RuntimeError):
    """Raised when the Pi CLI cannot be resolved or is incompatible."""


class IsolationUnavailableError(RuntimeError):
    """Raised when an explicitly requested isolation mode is unavailable."""


class _Missing(str):
    """Sentinel for values that were absent from the configuration."""


_MISSING = _Missing("")


def _cfg_value(cfg: Any, path: Sequence[str], default: Any = _MISSING) -> Any:
    current = cfg
    for key in path:
        if current is None:
            return default
        if isinstance(current, Mapping):
            if key not in current:
                return default
            current = current[key]
        else:
            if not hasattr(current, key):
                return default
            current = getattr(current, key)
    return default if current is None else current


def parse_version(text: str) -> tuple[int, int, int]:
    """Parse ``"1.10.0"`` / ``"0.87.0-rc.1"`` into a comparable 3-tuple."""
    match = re.match(r"\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?", str(text))
    if not match:
        raise PiCliError(f"cannot parse Pi version from {text!r}")
    return tuple(int(part or 0) for part in match.groups())  # type: ignore[return-value]


def format_version(version: tuple[int, int, int]) -> str:
    return ".".join(str(part) for part in version)


@dataclass(frozen=True)
class PiCliInfo:
    cli_path: Path
    package_dir: Path
    version_tuple: tuple[int, int, int]
    version: str = ""
    launcher: tuple[str, ...] = field(default_factory=tuple)
    source: str = ""

    def __post_init__(self) -> None:
        if not self.version:
            object.__setattr__(self, "version", format_version(self.version_tuple))
        if not self.launcher:
            object.__setattr__(self, "launcher", default_launcher(self.cli_path))

    def at_least(self, version: tuple[int, int, int]) -> bool:
        return self.version_tuple >= version


def default_launcher(cli_path: Path) -> tuple[str, ...]:
    """``node <cli.js>`` for JavaScript entrypoints, direct exec otherwise."""
    cli_path = Path(cli_path)
    if cli_path.suffix.lower() in {".js", ".mjs", ".cjs"}:
        return ("node", str(cli_path))
    return (str(cli_path),)


def _entrypoint(package_dir: Path) -> Path | None:
    """Locate the CLI entrypoint inside an installed Pi package directory."""
    package_json = package_dir / "package.json"
    if package_json.is_file():
        try:
            manifest = json.loads(package_json.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            manifest = {}
        bin_field = manifest.get("bin")
        candidates: list[Path] = []
        if isinstance(bin_field, str):
            candidates.append(package_dir / bin_field)
        elif isinstance(bin_field, dict):
            for key in ("pi", *sorted(bin_field)):
                value = bin_field.get(key)
                if isinstance(value, str):
                    candidates.append(package_dir / value)
        candidates.extend([package_dir / "dist" / "bundle" / "cli.js", package_dir / "dist" / "cli.js"])
        for candidate in candidates:
            if candidate.is_file():
                return candidate.resolve()
        return None
    for relative in ("dist/bundle/cli.js", "dist/cli.js"):
        candidate = package_dir / relative
        if candidate.is_file():
            return candidate.resolve()
    return None


def _package_dir_for_cli(cli_path: Path) -> Path | None:
    cli_path = cli_path.resolve()
    for parent in cli_path.parents:
        if (parent / "package.json").is_file():
            return parent
    return None


def _package_version(package_dir: Path) -> tuple[str, tuple[int, int, int]]:
    package_json = package_dir / "package.json"
    if not package_json.is_file():
        raise PiCliError(f"Pi package.json not found in {package_dir}")
    try:
        manifest = json.loads(package_json.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise PiCliError(f"Pi package.json is unreadable in {package_dir}: {error}") from error
    raw = str(manifest.get("version", ""))
    if not raw:
        raise PiCliError(f"Pi package.json has no version in {package_dir}")
    return raw, parse_version(raw)


def _info_from_cli(cli_path: Path, source: str) -> PiCliInfo:
    package_dir = _package_dir_for_cli(cli_path)
    if package_dir is None:
        raise PiCliError(f"cannot locate package.json for Pi CLI {cli_path}")
    raw, version_tuple = _package_version(package_dir)
    return PiCliInfo(cli_path=cli_path.resolve(), package_dir=package_dir.resolve(),
                     version_tuple=version_tuple, version=raw, launcher=default_launcher(cli_path.resolve()),
                     source=source)


def _candidate_from_path(candidate: Path, source: str) -> PiCliInfo | None:
    """Resolve one configured/discovered path (file, package dir, or node_modules)."""
    candidate = candidate.expanduser()
    if not candidate.exists():
        return None
    if candidate.is_dir():
        package_dir = candidate if (candidate / "package.json").is_file() else candidate / PACKAGE_NAME
        if not (package_dir / "package.json").is_file():
            return None
        entry = _entrypoint(package_dir)
        if entry is None:
            return None
        raw, version_tuple = _package_version(package_dir)
        return PiCliInfo(cli_path=entry, package_dir=package_dir.resolve(), version_tuple=version_tuple,
                         version=raw, launcher=default_launcher(entry), source=source)
    if candidate.is_file():
        package_dir = _package_dir_for_cli(candidate)
        if package_dir is None:
            raise PiCliError(f"cannot locate package.json for Pi CLI {candidate}")
        raw, version_tuple = _package_version(package_dir)
        return PiCliInfo(cli_path=candidate.resolve(), package_dir=package_dir.resolve(),
                         version_tuple=version_tuple, version=raw,
                         launcher=default_launcher(candidate.resolve()), source=source)
    return None


def _npm_global_roots() -> list[tuple[Path, str]]:
    roots: list[tuple[Path, str]] = []
    env_root = os.environ.get("NPM_GLOBAL_ROOT")
    if env_root:
        roots.append((Path(env_root), "env:NPM_GLOBAL_ROOT"))
    # ``NPM_GLOBAL_ROOT`` is the explicit list of global roots: when set, do
    # not shell out to ``npm root -g`` (deterministic/offline resolution).
    npm = None if env_root else shutil.which("npm")
    if npm:
        try:
            completed = subprocess.run([npm, "root", "-g"], capture_output=True, text=True, timeout=15)
        except (OSError, subprocess.SubprocessError):
            completed = None
        if completed is not None and completed.returncode == 0 and completed.stdout.strip():
            roots.append((Path(completed.stdout.strip()), "npm root -g"))
    return roots


def resolve_pi_cli(
    cfg: Any,
    repo_root: Path | str,
    *,
    check_version: bool = True,
    prefer_codemode: bool = False,
) -> PiCliInfo:
    """Resolve the Pi CLI following the plan's priority order.

    ``cfg.algorithm["pi_cli"]`` (explicit path) and ``FRONTIER_PI_CLI`` env
    override everything.  An explicit path that does not exist or is too old
    raises ``PiCliError`` (no silent fallback to a different Pi build).  When
    ``prefer_codemode`` is true and no explicit path was set, a global install
    at ``>= CODEMODE_VERSION`` (1.10.0) takes precedence over an older repo
    ``node_modules`` pin so built-in codemode can activate.
    """
    repo_root = Path(repo_root)
    explicit = _cfg_value(cfg, ("algorithm", "pi_cli"), _MISSING)
    env_explicit = os.environ.get("FRONTIER_PI_CLI", "").strip()
    search: list[tuple[str, Any]] = []
    if explicit is not _MISSING and str(explicit).strip():
        search.append(("cfg.algorithm.pi_cli", Path(str(explicit).strip())))
    if env_explicit:
        search.append(("FRONTIER_PI_CLI", Path(env_explicit)))
    local = repo_root / "node_modules" / PACKAGE_NAME
    search.append(("repo node_modules", local))
    explicit_count = len(search)
    for root, label in _npm_global_roots():
        search.append((f"{label} ({root})", root / PACKAGE_NAME))

    too_old: PiCliError | None = None
    first_valid: PiCliInfo | None = None
    for index, (source, candidate) in enumerate(search):
        is_explicit = index < explicit_count and not source.startswith("repo node_modules")
        try:
            info = _candidate_from_path(candidate, source)
        except PiCliError:
            raise
        if info is None:
            if is_explicit:
                raise PiCliError(f"configured Pi CLI does not exist or has no entrypoint: {candidate} (from {source})")
            continue
        if check_version and info.version_tuple < MIN_VERSION:
            error = PiCliError(f"Pi CLI {info.cli_path} (source: {source}) has version {info.version}; "
                               f"require >= {format_version(MIN_VERSION)}")
            if is_explicit:
                raise error
            if too_old is None:
                too_old = error
            continue
        if not prefer_codemode or is_explicit or info.at_least(CODEMODE_VERSION):
            return info
        if first_valid is None:
            first_valid = info
    if first_valid is not None:
        return first_valid
    if too_old is not None:
        raise too_old
    raise PiCliError(
        "Pi CLI not found. Set algorithm.pi_cli or FRONTIER_PI_CLI, install "
        f"{PACKAGE_NAME} in {repo_root / 'node_modules'}, or install it globally "
        f"(require >= {format_version(MIN_VERSION)}). Searched: "
        + ", ".join(f"{label} ({path})" for label, path in search)
    )


def pi_command_args(
    info: PiCliInfo,
    *,
    state_dir: Path | str,
    extension_path: Path | str,
    provider: str,
    model: str,
    enable_codemode: bool = False,
    thinking: str | None = None,
    session_path: Path | str | None = None,
    launcher: Sequence[str] | None = None,
) -> list[str]:
    """Build the full Pi RPC argv for a resolved CLI."""
    state_dir = Path(state_dir)
    session = Path(session_path) if session_path is not None else state_dir / "session.jsonl"
    args = [*(launcher if launcher is not None else info.launcher)]
    args += [
        "--mode", "rpc",
        "--provider", str(provider),
        "--model", str(model),
        "--session", str(session),
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--extension", str(extension_path),
    ]
    if info.at_least(MCP_FLAGS_VERSION):
        args += ["--no-mcp", "--no-themes"]
    if enable_codemode and info.at_least(CODEMODE_VERSION):
        # Under --no-extensions, built-in extensions are skipped unless explicitly
        # loaded; pair `--extension builtin:codemode` with additive `--tools +codemode`.
        args += ["--extension", "builtin:codemode", "--tools", "+codemode"]
    if thinking:
        args += ["--thinking", str(thinking)]
    return args


def _configured_thinking(cfg: Any, override: str | None) -> str | None:
    if override:
        return str(override)
    if cfg is None:
        return None
    for key in ("thinking", "reasoning_effort"):
        value = _cfg_value(cfg, ("algorithm", key), _MISSING)
        if value is not _MISSING and str(value).strip():
            return str(value).strip()
    for key in ("reasoning_effort",):
        value = _cfg_value(cfg, ("llm", key), _MISSING)
        if value is not _MISSING and str(value).strip():
            return str(value).strip()
    return None


def pi_base_command(
    info: PiCliInfo,
    *,
    state_dir: Path | str,
    extension_path: Path | str,
    provider: str,
    model: str,
    cfg: Any = None,
    enable_codemode: bool | None = None,
    thinking: str | None = None,
    session_path: Path | str | None = None,
) -> list[str]:
    """``pi_command_args`` with options defaulting from ``cfg.algorithm``."""
    if enable_codemode is None:
        configured = _cfg_value(cfg, ("algorithm", "enable_codemode"), False) if cfg is not None else False
        enable_codemode = bool(configured)
    return pi_command_args(
        info,
        state_dir=state_dir,
        extension_path=extension_path,
        provider=provider,
        model=model,
        enable_codemode=bool(enable_codemode),
        thinking=_configured_thinking(cfg, thinking),
        session_path=session_path,
    )


def _is_secret_env(name: str) -> bool:
    upper = name.upper()
    if upper in SECRET_ENV_VARS:
        return True
    if upper.startswith(_SECRET_PREFIXES):
        return True
    if upper.endswith(_SECRET_SUFFIXES):
        return True
    return False


def build_clean_env(
    *,
    agent_dir: Path | str,
    config_path: Path | str,
    inherit_home: bool = False,
    inherit_non_secret: bool = False,
    extra: Mapping[str, str] | None = None,
    source: Mapping[str, str] | None = None,
) -> dict[str, str]:
    """Build the child environment.

    In strict allowlist mode (``inherit_non_secret=False``, used by ``bwrap``),
    only non-secret allowlisted base/toolchain variables (plus optional
    ``HOME``-family variables) are passed through.  In workspace/container mode
    (``inherit_non_secret=True``), all non-secret runtime environment variables
    are preserved so native bash/Python tools see the full host toolchain and
    physical compute environment, while every secret-looking variable is still
    strictly stripped.
    """
    parent = dict(os.environ if source is None else source)
    env: dict[str, str] = {}
    for name, value in parent.items():
        upper = name.upper()
        if upper in _INJECTED_ENV or _is_secret_env(name) or _is_blocked_benchmark_env(name):
            continue
        if inherit_non_secret or upper in _PASSTHROUGH_ENV or (inherit_home and upper in _HOME_VARS):
            env[name] = value
    for name, value in (extra or {}).items():
        if name.upper() in _INJECTED_ENV or _is_secret_env(name) or _is_blocked_benchmark_env(name):
            raise ValueError(f"refusing to inject protected/secret/benchmark-source environment variable {name!r}")
        env[name] = str(value)
    env["PI_CODING_AGENT_DIR"] = str(agent_dir)
    env["FRONTIER_PI_CONFIG"] = str(config_path)
    return env


def probe_bwrap(bwrap: str | None = None) -> bool:
    """Probe whether bubblewrap can create the required user namespace sandbox."""
    if not sys.platform.startswith("linux"):
        return False
    executable = bwrap or shutil.which("bwrap")
    if not executable:
        return False
    try:
        completed = subprocess.run([executable, *_BWRAP_PROBE_ARGS],
                                   capture_output=True, timeout=10, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        return False
    return completed.returncode == 0


def _plan_bwrap_mounts(
    *,
    workspace_dir: Path,
    state_dir: Path,
    task_files_dir: Path | None,
    archive_dir: Path | None,
    harness_tools_dir: Path | None,
    extra_ro_binds: Sequence[Path],
    extra_rw_binds: Sequence[Path],
    allowed_read_roots: Sequence[Path],
) -> list[str]:
    """Return bwrap arguments that mask ancestor directories of ``state_dir``.

    ``/`` is already mounted read-only by the caller.  Anything outside the
    explicitly allowed read roots (repository, workspace, home, ``/tmp``) is
    hidden behind an empty tmpfs so a sibling ``candidates/`` directory of
    ``state_dir`` (inside ``output_dir``) is not visible.  ``state_dir``
    itself is bound read-write afterwards.
    """
    workspace_dir = workspace_dir.resolve()
    state_dir = state_dir.resolve()
    harness_root = workspace_dir.parent.resolve() if workspace_dir.parent != workspace_dir else None
    allowed = [workspace_dir, state_dir, Path("/tmp"), *[Path(p).resolve() for p in allowed_read_roots]]
    if harness_root is not None:
        allowed.append(harness_root)
    hidden: list[Path] = []
    # Only mask ancestors that sit below a directory we are allowed to hide
    # content in.  Walking from the top: when an ancestor is not an allowed
    # root and no allowed root lies inside it, mask it and stop; when an
    # allowed root lies inside it (e.g. the harness root) we mask each child
    # along the path to state_dir that is neither the target nor allowed.
    chain = list(reversed(state_dir.parents))  # [/, /a, /a/b, ...]
    if state_dir.parent == state_dir:
        return []

    def contains(n: Path) -> bool:
        return any(n == root or n in root.parents for root in allowed)

    for ancestor in chain:
        if ancestor == Path("/") or ancestor == Path(state_dir.anchor):
            continue
        if contains(ancestor):
            continue
        # Lowest non-allowed ancestor on the chain: hide it and stop.
        hidden.append(ancestor)
        break
    mounts: list[str] = []
    for directory in hidden:
        mounts += ["--tmpfs", str(directory)]
    return mounts


def _plan_sensitive_masks(
    masked_paths: Sequence[Path | str],
    *,
    protected_roots: Sequence[Path],
) -> tuple[list[str], int]:
    """Return bwrap mount args that hide sensitive host/benchmark paths.

    Directories are covered with an empty ``--tmpfs`` and files with
    ``--ro-bind /dev/null``.  Any candidate that equals or is an ancestor of
    a protected root (workspace, state, agent dir, Pi CLI package, staged
    inputs, or writable binds) is skipped so runtime execution is never broken.
    """
    protected = [p.resolve() for p in protected_roots]

    def protects_target(candidate: Path) -> bool:
        return any(candidate == root or candidate in root.parents for root in protected)

    unique: list[Path] = []
    seen: set[Path] = set()
    for raw in masked_paths:
        if not raw:
            continue
        resolved = Path(raw).resolve()
        if resolved not in seen:
            seen.add(resolved)
            unique.append(resolved)
    unique.sort(key=lambda p: (len(p.parts), str(p)))

    mounts: list[str] = []
    count = 0
    for target in unique:
        if not target.exists() or target == Path(target.anchor) or protects_target(target):
            continue
        if target.is_dir():
            mounts += ["--tmpfs", str(target)]
            count += 1
        elif target.is_file():
            mounts += ["--ro-bind", "/dev/null", str(target)]
            count += 1
    return mounts, count


def build_isolated_command(
    base_argv: Sequence[str],
    *,
    cli_info: PiCliInfo,
    repo_root: Path | str,
    workspace_dir: Path | str,
    state_dir: Path | str,
    agent_dir: Path | str,
    config_path: Path | str,
    task_files_dir: Path | str | None = None,
    archive_dir: Path | str | None = None,
    harness_tools_dir: Path | str | None = None,
    isolation_mode: str = "auto",
    bwrap_path: str | None = None,
    probe: Any = None,
    extra_ro_binds: Sequence[Path | str] = (),
    extra_rw_binds: Sequence[Path | str] = (),
    masked_paths: Sequence[Path | str] = (),
    inherit_home: bool = False,
    extra_env: Mapping[str, str] | None = None,
) -> IsolatedCommand:
    """Wrap ``base_argv`` with the requested isolation mode.

    ``probe`` is injectable for tests (defaults to :func:`probe_bwrap`).
    """
    requested = str(isolation_mode or "auto").lower()
    if requested not in ISOLATION_MODES:
        raise ValueError(f"unknown isolation_mode {isolation_mode!r}; expected one of {ISOLATION_MODES}")
    workspace = Path(workspace_dir).resolve()
    state = Path(state_dir).resolve()
    agent = Path(agent_dir).resolve()
    workspace.mkdir(parents=True, exist_ok=True)
    state.mkdir(parents=True, exist_ok=True)
    agent.mkdir(parents=True, exist_ok=True)

    probe_fn = probe if probe is not None else probe_bwrap
    metadata: dict[str, Any] = {
        "pi_version": cli_info.version,
        "pi_cli": str(cli_info.cli_path),
        "pi_package_dir": str(cli_info.package_dir),
        "pi_cli_source": cli_info.source,
        "isolation_mode_requested": requested,
        "isolation_mode_effective": "",
        "bwrap_probe": None,
    }

    def bwrap_available() -> bool:
        # Real bubblewrap only exists on Linux; an injected probe (tests, or a
        # host that provides a shim) is honoured on any platform.
        if probe is None and not sys.platform.startswith("linux"):
            return False
        try:
            if probe is not None:
                return bool(probe(bwrap_path))
            return bool(probe_bwrap(bwrap_path))
        except Exception:  # noqa: BLE001 - a broken probe is "unavailable"
            return False

    effective = requested
    if requested == "auto":
        if bwrap_available():
            metadata["bwrap_probe"] = "available"
            effective = "bwrap"
        else:
            metadata["bwrap_probe"] = "unavailable"
            effective = "container"
    elif requested == "bwrap":
        if not bwrap_available():
            raise IsolationUnavailableError(
                "isolation_mode='bwrap' was requested but bubblewrap is unavailable on this host "
                f"(platform={sys.platform}); use isolation_mode='auto' or 'container'"
            )
        metadata["bwrap_probe"] = "available"
        effective = "bwrap"
    metadata["isolation_mode_effective"] = effective

    if effective == "bwrap":
        bwrap = bwrap_path or shutil.which("bwrap") or "bwrap"
        repo = Path(repo_root).resolve()
        allowed_roots = [repo, workspace, state]
        bwrap_args: list[str] = ["--die-with-parent", "--unshare-pid"]
        # Read-only root, clean writable scratch, devices, proc.
        bwrap_args += ["--ro-bind", "/", "/"]
        bwrap_args += ["--tmpfs", "/tmp"]
        bwrap_args += ["--dev", "/dev"]
        bwrap_args += ["--tmpfs", "/dev/shm"]
        bwrap_args += ["--proc", "/proc"]
        # Hide host ancestors of the state dir that are outside the allowed
        # roots (e.g. output_dir/candidates next to output_dir/harness_pi).
        bwrap_args += _plan_bwrap_mounts(
            workspace_dir=workspace,
            state_dir=state,
            task_files_dir=Path(task_files_dir) if task_files_dir else None,
            archive_dir=Path(archive_dir) if archive_dir else None,
            harness_tools_dir=Path(harness_tools_dir) if harness_tools_dir else None,
            extra_ro_binds=[Path(p) for p in extra_ro_binds],
            extra_rw_binds=[Path(p) for p in extra_rw_binds],
            allowed_read_roots=allowed_roots,
        )
        protected_roots = [
            workspace, state, agent, Path(cli_info.package_dir).resolve(),
            *[Path(p).resolve() for p in (task_files_dir, archive_dir, harness_tools_dir) if p],
            *[Path(p).resolve() for p in extra_rw_binds],
        ]
        mask_args, masked_count = _plan_sensitive_masks(masked_paths, protected_roots=protected_roots)
        bwrap_args += mask_args
        metadata["masked_paths_count"] = masked_count
        # Writable agent state (model config, session) and workspace.  ``/``
        # is already RO so these overlays are what make them writable.
        bwrap_args += ["--bind", str(agent), str(agent)]
        bwrap_args += ["--bind", str(workspace), str(workspace)]
        bwrap_args += ["--bind", str(state), str(state)]
        # Writable: the harness writes exported tools here whenever the agent publishes one.
        if harness_tools_dir:
            resolved = Path(harness_tools_dir).resolve()
            resolved.mkdir(parents=True, exist_ok=True)
            bwrap_args += ["--bind", str(resolved), str(resolved)]
        # Kernel-enforced read-only overlays for the staged immutable inputs.
        for path in (task_files_dir, archive_dir):
            if path:
                resolved = Path(path).resolve()
                resolved.mkdir(parents=True, exist_ok=True)
                bwrap_args += ["--ro-bind", str(resolved), str(resolved)]
        for path in extra_ro_binds:
            resolved = Path(path).resolve()
            bwrap_args += ["--ro-bind", str(resolved), str(resolved)]
        for path in extra_rw_binds:
            resolved = Path(path).resolve()
            resolved.mkdir(parents=True, exist_ok=True)
            bwrap_args += ["--bind", str(resolved), str(resolved)]
        bwrap_args += ["--chdir", str(workspace)]
        # NOTE: no --unshare-net — the local StreamingBudgetProxy must remain reachable.
        env = build_clean_env(agent_dir=agent, config_path=config_path,
                              inherit_home=True, extra=extra_env)
        argv = [bwrap, *bwrap_args, *base_argv]
        return IsolatedCommand(argv=argv, cwd=workspace, env=env, metadata=metadata,
                               use_process_group=False, bwrap_path=bwrap)

    # container / none: cwd + full non-secret runtime env; caller uses process groups + killpg.
    env = build_clean_env(agent_dir=agent, config_path=config_path,
                          inherit_home=effective == "container",
                          inherit_non_secret=True, extra=extra_env)
    return IsolatedCommand(argv=list(base_argv), cwd=workspace, env=env, metadata=metadata,
                           use_process_group=True, bwrap_path=None)


@dataclass
class IsolatedCommand:
    argv: list[str]
    cwd: Path
    env: dict[str, str]
    metadata: dict[str, Any]
    use_process_group: bool = True
    bwrap_path: str | None = None

    def popen_kwargs(self) -> dict[str, Any]:
        if sys.platform == "win32":
            return {"creationflags": getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)}
        return {"start_new_session": True}


def kill_process_group(process: Any, *, grace_seconds: float = 2.0) -> None:
    """Terminate a child and its descendants (process group aware)."""
    if process is None:
        return
    pid = getattr(process, "pid", None)
    if sys.platform == "win32":
        if getattr(process, "poll", lambda: None)() is None and pid:
            try:
                subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)],
                               capture_output=True, timeout=10)
            except (OSError, subprocess.SubprocessError):
                pass
        try:
            process.kill()
        except Exception:  # noqa: BLE001
            pass
    else:
        if pid:
            try:
                os.killpg(os.getpgid(pid), signal.SIGTERM)
            except (ProcessLookupError, PermissionError, OSError):
                pass
        try:
            process.terminate()
        except Exception:  # noqa: BLE001
            pass
        try:
            process.wait(timeout=grace_seconds)
        except Exception:  # noqa: BLE001
            if pid:
                try:
                    os.killpg(os.getpgid(pid), signal.SIGKILL)
                except (ProcessLookupError, PermissionError, OSError):
                    pass
            try:
                process.kill()
            except Exception:  # noqa: BLE001
                pass
    try:
        process.wait(timeout=5)
    except Exception:  # noqa: BLE001
        pass


#: Alias with a descriptive name for async callers (interrupt a timed-out run).
terminate_process_tree = kill_process_group


def _collect_descendant_pids(root_pid: int, ppid_map: Mapping[int, int]) -> list[int]:
    """Return all descendant PIDs of ``root_pid`` (excluding ``root_pid``), children before parents."""
    children: dict[int, list[int]] = {}
    for pid, ppid in ppid_map.items():
        if pid != ppid:
            children.setdefault(ppid, []).append(pid)
    ordered: list[int] = []
    seen: set[int] = {root_pid}
    stack = [root_pid]
    while stack:
        current = stack.pop()
        for child in children.get(current, ()):
            if child not in seen:
                seen.add(child)
                ordered.append(child)
                stack.append(child)
    ordered.reverse()
    return ordered


def _linux_proc_ppid_map() -> dict[int, int]:
    ppids: dict[int, int] = {}
    proc = Path("/proc")
    if not proc.is_dir():
        return ppids
    for entry in proc.iterdir():
        if not entry.name.isdigit():
            continue
        try:
            stat_text = (entry / "stat").read_text(encoding="utf-8", errors="ignore")
            rparen = stat_text.rfind(")")
            if rparen < 0:
                continue
            fields = stat_text[rparen + 2:].split()
            if len(fields) >= 2:
                ppids[int(entry.name)] = int(fields[1])
        except (OSError, ValueError):
            continue
    return ppids


def _collect_scoped_pids(
    scope_token: str,
    environ_map: Mapping[int, bytes],
    *,
    exclude_pids: set[int] | frozenset[int] = frozenset(),
) -> list[int]:
    """Return sorted PIDs whose NUL-delimited environ contains exact ``FRONTIER_RUN_SCOPE=<token>``."""
    token = str(scope_token or "").strip()
    if not token:
        return []
    needle = f"FRONTIER_RUN_SCOPE={token}".encode("utf-8")
    matched: list[int] = []
    for pid, raw_env in environ_map.items():
        if pid <= 1 or pid in exclude_pids:
            continue
        if needle in raw_env.split(b"\x00"):
            matched.append(pid)
    matched.sort()
    return matched


def _linux_proc_environ_map(exclude_pids: set[int] | frozenset[int] = frozenset()) -> dict[int, bytes]:
    environs: dict[int, bytes] = {}
    proc = Path("/proc")
    if not proc.is_dir():
        return environs
    for entry in proc.iterdir():
        if not entry.name.isdigit():
            continue
        pid = int(entry.name)
        if pid <= 1 or pid in exclude_pids:
            continue
        try:
            environs[pid] = (entry / "environ").read_bytes()
        except (OSError, PermissionError):
            continue
    return environs


def cleanup_descendant_processes(
    root_pid: int | None,
    *,
    grace_seconds: float = 0.5,
    run_scope: str | None = None,
    exclude_cmdline_substrings: tuple[str, ...] = (),
) -> int:
    """Terminate lingering descendant and run-scoped orphan processes without harming ``root_pid`` or self.

    Used right after a task turn completes (before official evaluation starts) and on run
    shutdown so stray background/orphaned (including ``nohup`` reparented) local benchmark
    workers cannot contend for CPUs.
    """
    has_root = bool(root_pid and root_pid > 0)
    scope = str(run_scope or "").strip()
    if not sys.platform.startswith("linux") or (not has_root and not scope):
        return 0
    descendants = _collect_descendant_pids(root_pid, _linux_proc_ppid_map()) if has_root else []
    exclude: set[int] = {os.getpid()}
    if has_root:
        exclude.add(int(root_pid))  # type: ignore[arg-type]
    scoped = _collect_scoped_pids(scope, _linux_proc_environ_map(exclude), exclude_pids=exclude) if scope else []
    needles = tuple(s for s in exclude_cmdline_substrings if s)
    targets: list[int] = []
    seen: set[int] = set(exclude)
    for pid in (*descendants, *scoped):
        if pid > 1 and pid not in seen:
            if needles:
                try:
                    cmdline = Path(f"/proc/{pid}/cmdline").read_bytes().replace(b"\x00", b" ").decode("utf-8", "replace")
                    if any(needle in cmdline for needle in needles):
                        seen.add(pid)
                        continue
                except (OSError, PermissionError):
                    pass
            seen.add(pid)
            targets.append(pid)
    if not targets:
        return 0
    safe_pgids: set[int] = set()
    try:
        safe_pgids.add(os.getpgid(os.getpid()))
    except OSError:
        pass
    if has_root:
        try:
            safe_pgids.add(os.getpgid(int(root_pid)))  # type: ignore[arg-type]
        except OSError:
            pass
    pgids_to_kill: set[int] = set()
    for pid in targets:
        try:
            pgid = os.getpgid(pid)
            if pgid not in safe_pgids:
                pgids_to_kill.add(pgid)
        except OSError:
            pass
    for pgid in pgids_to_kill:
        try:
            os.killpg(pgid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError, OSError):
            pass
    for pid in targets:
        try:
            os.kill(pid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError, OSError):
            pass
    if grace_seconds > 0:
        import time as _time
        deadline = _time.monotonic() + grace_seconds
        while _time.monotonic() < deadline:
            alive = [pid for pid in targets if Path(f"/proc/{pid}").exists()]
            if not alive:
                return len(targets)
            _time.sleep(0.05)
    for pgid in pgids_to_kill:
        try:
            os.killpg(pgid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError, OSError):
            pass
    for pid in targets:
        try:
            os.kill(pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError, OSError):
            pass
    return len(targets)
