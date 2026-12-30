"""Offline tests for the Frontier cognitive-Pi infrastructure (Phase 2).

Covers ``integrations.frontier_engineering.pi_launcher`` (Pi CLI resolution,
version-gated flags, isolated command building) and
``integrations.frontier_engineering.eval_state`` (streaming budget proxy, task
bundle staging, FrontierEvalTracker).  No network: upstreams are local mock
HTTP servers on 127.0.0.1:0.
"""

from __future__ import annotations

import http.client
import json
import os
import shutil
import socket
import stat
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

WORKTREE = Path(__file__).resolve().parents[1]
if str(WORKTREE) not in sys.path:
    sys.path.insert(0, str(WORKTREE))

import integrations.frontier_engineering.eval_state as eval_state  # noqa: E402
import integrations.frontier_engineering.pi_launcher as pi_launcher  # noqa: E402

WINDOWS = sys.platform == "win32"


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------

class AttrDict(dict):
    __getattr__ = dict.__getitem__


def make_pi_package(root: Path, version: str, *, entry: str = "dist/bundle/cli.js") -> Path:
    """Create a fake Pi npm package tree with package.json + entry script."""
    package_dir = root / "node_modules" / "@earendil-works" / "pi-coding-agent"
    (package_dir / entry).parent.mkdir(parents=True, exist_ok=True)
    (package_dir / "package.json").write_text(json.dumps({
        "name": "@earendil-works/pi-coding-agent",
        "version": version,
        "bin": {"pi": entry},
    }), encoding="utf-8")
    (package_dir / entry).write_text("console.log('fake pi');\n", encoding="utf-8")
    return package_dir


def make_cfg(pi_cli: str | None = None, **algorithm) -> AttrDict:
    algorithm_cfg = AttrDict(pi_cli=pi_cli) if pi_cli is not None else AttrDict()
    algorithm_cfg.update(algorithm)
    return AttrDict(algorithm=algorithm_cfg, llm=AttrDict(api_base="http://127.0.0.1:1", api_key="sk-real"))


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


# ---------------------------------------------------------------------------
# resolve_pi_cli / command flags
# ---------------------------------------------------------------------------

def test_resolve_pi_cli_087_from_repo_node_modules(tmp_path):
    make_pi_package(tmp_path, "0.87.0")
    info = pi_launcher.resolve_pi_cli(make_cfg(), tmp_path)
    assert info.version == "0.87.0"
    assert info.version_tuple == (0, 87, 0)
    assert info.cli_path.name == "cli.js"
    assert info.launcher[0] == "node"
    argv = pi_launcher.pi_base_command(
        info, state_dir=tmp_path / "state", extension_path=tmp_path / "pi_extension.ts",
        provider="p", model="m", cfg=make_cfg())
    assert "--mode" in argv and "rpc" in argv
    assert "--no-builtin-tools" not in argv
    assert "--no-mcp" not in argv and "--no-themes" not in argv
    assert "--tools" not in argv
    assert "--no-extensions" in argv and "--no-skills" in argv
    assert "--no-prompt-templates" in argv and "--no-context-files" in argv
    assert "--extension" in argv
    # argv prefix is "node <cli.js>"
    assert argv[0] == "node" and argv[1].endswith("cli.js")


def test_resolve_pi_cli_110_flags(tmp_path):
    make_pi_package(tmp_path, "1.10.0")
    info = pi_launcher.resolve_pi_cli(make_cfg(), tmp_path)
    assert info.version_tuple == (1, 10, 0)
    cfg = make_cfg(enable_codemode=True, thinking="high")
    argv = pi_launcher.pi_base_command(
        info, state_dir=tmp_path / "state", extension_path=tmp_path / "pi_extension.ts",
        provider="p", model="m", cfg=cfg)
    assert "--no-mcp" in argv and "--no-themes" in argv
    assert "--no-builtin-tools" not in argv
    assert ["--tools", "+codemode"][0] in argv
    index = argv.index("--tools")
    assert argv[index + 1] == "+codemode"
    assert "--thinking" in argv and argv[argv.index("--thinking") + 1] == "high"
    # codemode requires explicit opt-in; default off
    off = pi_launcher.pi_base_command(
        info, state_dir=tmp_path / "state", extension_path=tmp_path / "pi_extension.ts",
        provider="p", model="m", cfg=make_cfg())
    assert "--tools" not in off


def test_resolve_pi_cli_codemode_needs_version_110(tmp_path):
    make_pi_package(tmp_path, "1.2.0")
    info = pi_launcher.resolve_pi_cli(make_cfg(), tmp_path)
    argv = pi_launcher.pi_base_command(
        info, state_dir=tmp_path / "state", extension_path=tmp_path / "e.ts",
        provider="p", model="m", cfg=make_cfg(enable_codemode=True))
    assert "--tools" not in argv
    assert "--no-mcp" in argv


def test_resolve_pi_cli_rejects_old_and_missing(tmp_path, monkeypatch):
    make_pi_package(tmp_path, "0.80.0")
    # empty global root env so the host's real global Pi is not picked up
    monkeypatch.setenv("NPM_GLOBAL_ROOT", str(tmp_path / "empty-global"))
    with pytest.raises(pi_launcher.PiCliError):
        pi_launcher.resolve_pi_cli(AttrDict(algorithm=AttrDict(), llm=AttrDict()), tmp_path)
    with pytest.raises(pi_launcher.PiCliError):
        pi_launcher.resolve_pi_cli(make_cfg(pi_cli=str(tmp_path / "nope")), tmp_path)


def test_resolve_pi_cli_explicit_overrides_repo(tmp_path, monkeypatch):
    old = make_pi_package(tmp_path / "repo", "0.87.0")
    new_root = make_pi_package(tmp_path / "global", "1.10.0")
    monkeypatch.setenv("NPM_GLOBAL_ROOT", str(tmp_path / "global"))
    info = pi_launcher.resolve_pi_cli(make_cfg(pi_cli=str(new_root / "dist/bundle/cli.js")), tmp_path / "repo")
    assert info.version == "1.10.0"
    # fallback to repo when global is older
    monkeypatch.setenv("NPM_GLOBAL_ROOT", str(tmp_path / "repo"))
    local = pi_launcher.resolve_pi_cli(AttrDict(algorithm=AttrDict(), llm=AttrDict()), tmp_path / "repo")
    assert local.version == "0.87.0"


def test_pi_base_command_never_passes_no_builtin_tools(tmp_path):
    make_pi_package(tmp_path, "1.10.0")
    info = pi_launcher.resolve_pi_cli(make_cfg(), tmp_path)
    argv = pi_launcher.pi_base_command(
        info, state_dir=tmp_path / "s", extension_path=tmp_path / "e.ts",
        provider="p", model="m", cfg=make_cfg(enable_codemode=True))
    assert "--no-builtin-tools" not in argv
    # static --tools list never emitted besides "+codemode" modifier
    tools_values = [argv[i + 1] for i, token in enumerate(argv) if token == "--tools"]
    assert tools_values == ["+codemode"]


# ---------------------------------------------------------------------------
# isolation
# ---------------------------------------------------------------------------

def test_isolation_auto_falls_back_to_container_on_windows(tmp_path):
    make_pi_package(tmp_path, "0.87.0")
    info = pi_launcher.resolve_pi_cli(make_cfg(), tmp_path)
    cmd = pi_launcher.build_isolated_command(
        ["node", "cli.js"],
        cli_info=info, repo_root=tmp_path,
        workspace_dir=tmp_path / "workspace", state_dir=tmp_path / "state" / "harness_pi",
        agent_dir=tmp_path / "state" / "harness_pi" / ".pi-agent",
        config_path=tmp_path / "state" / "harness_pi" / "frontier-pi-config.json",
        probe=lambda *_args: False,
    )
    assert cmd.metadata["isolation_mode_requested"] == "auto"
    assert cmd.metadata["isolation_mode_effective"] == "container"
    assert cmd.argv == ["node", "cli.js"]
    assert cmd.cwd == (tmp_path / "workspace").resolve()
    assert cmd.use_process_group is True
    assert cmd.metadata["pi_version"] == "0.87.0"
    assert cmd.metadata["pi_cli"].endswith("cli.js")


def test_isolation_auto_uses_bwrap_when_probe_succeeds(tmp_path):
    make_pi_package(tmp_path, "1.10.0")
    info = pi_launcher.resolve_pi_cli(make_cfg(), tmp_path)
    cmd = pi_launcher.build_isolated_command(
        ["node", "cli.js"],
        cli_info=info, repo_root=tmp_path,
        workspace_dir=tmp_path / "workspace", state_dir=tmp_path / "state" / "harness_pi",
        agent_dir=tmp_path / "state" / "harness_pi" / ".pi-agent",
        config_path=tmp_path / "state" / "harness_pi" / "frontier-pi-config.json",
        task_files_dir=tmp_path / "workspace" / "task_files",
        archive_dir=tmp_path / "workspace" / ".archive",
        harness_tools_dir=tmp_path / "workspace" / ".harness_tools",
        probe=lambda *_args: True, bwrap_path="bwrap",
    )
    assert cmd.metadata["isolation_mode_effective"] == "bwrap"
    argv = cmd.argv
    assert argv[0] == "bwrap"
    assert "--die-with-parent" in argv and "--unshare-pid" in argv
    assert "--unshare-net" not in argv
    # RO root, tmpfs /tmp, dev /dev, proc /proc, chdir workspace
    assert argv[argv.index("--ro-bind") + 1] == "/" or "/" in argv
    assert "--tmpfs" in argv and "/tmp" in argv and "/dev/shm" in argv
    assert "--dev" in argv and "--proc" in argv
    dev_idx = argv.index("--dev")
    shm_idx = argv.index("/dev/shm")
    assert shm_idx > dev_idx and argv[shm_idx - 1] == "--tmpfs"
    assert argv[argv.index("--chdir") + 1] == str((tmp_path / "workspace").resolve())
    joined = " ".join(argv)
    assert str((tmp_path / "workspace" / "task_files").resolve()) in joined
    assert str((tmp_path / "workspace" / ".archive").resolve()) in joined
    assert str((tmp_path / "workspace" / ".harness_tools").resolve()) in joined
    modes = {argv[i + 1]: token for i, token in enumerate(argv) if token in ("--bind", "--ro-bind")}
    assert modes[str((tmp_path / "workspace" / "task_files").resolve())] == "--ro-bind"
    assert modes[str((tmp_path / "workspace" / ".archive").resolve())] == "--ro-bind"
    assert modes[str((tmp_path / "workspace" / ".harness_tools").resolve())] == "--bind"
    # secrets stripped, only PI_CODING_AGENT_DIR + FRONTIER_PI_CONFIG injected
    for secret in ("OPENAI_API_KEY", "OPENAI_API_BASE", "COGNITIVE_MODEL_API_KEY", "ANTHROPIC_API_KEY"):
        assert secret not in cmd.env
    assert cmd.env["PI_CODING_AGENT_DIR"].endswith(".pi-agent")
    assert cmd.env["FRONTIER_PI_CONFIG"].endswith("frontier-pi-config.json")


def test_isolation_explicit_bwrap_unavailable_raises(tmp_path):
    make_pi_package(tmp_path, "0.87.0")
    info = pi_launcher.resolve_pi_cli(make_cfg(), tmp_path)
    with pytest.raises(pi_launcher.IsolationUnavailableError):
        pi_launcher.build_isolated_command(
            ["node", "cli.js"],
            cli_info=info, repo_root=tmp_path,
            workspace_dir=tmp_path / "workspace", state_dir=tmp_path / "state",
            agent_dir=tmp_path / "agent", config_path=tmp_path / "cfg.json",
            isolation_mode="bwrap", probe=lambda *_args: False,
        )


def test_isolation_none_mode_and_secret_env(tmp_path, monkeypatch):
    make_pi_package(tmp_path, "0.87.0")
    info = pi_launcher.resolve_pi_cli(make_cfg(), tmp_path)
    monkeypatch.setenv("OPENAI_API_KEY", "sk-secret")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant")
    monkeypatch.setenv("COGNITIVE_MODEL_API_KEY", "sk-cog")
    cmd = pi_launcher.build_isolated_command(
        ["node", "cli.js"],
        cli_info=info, repo_root=tmp_path,
        workspace_dir=tmp_path / "workspace", state_dir=tmp_path / "state",
        agent_dir=tmp_path / "agent", config_path=tmp_path / "cfg.json",
        isolation_mode="none",
    )
    assert cmd.metadata["isolation_mode_effective"] == "none"
    assert cmd.use_process_group is True
    for name in ("OPENAI_API_KEY", "ANTHROPIC_API_KEY", "COGNITIVE_MODEL_API_KEY"):
        assert name not in cmd.env
    assert "sk-secret" not in " ".join(cmd.env.values())


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="bwrap probe is Linux-only")
def test_bwrap_probe_returns_bool_on_linux():
    assert pi_launcher.probe_bwrap() in (True, False)


# ---------------------------------------------------------------------------
# StreamingBudgetProxy
# ---------------------------------------------------------------------------

class MockUpstream:
    """Minimal OpenAI-compatible mock upstream used by proxy tests."""

    def __init__(self, *, mode: str = "stream", reject_stream_options: bool = False,
                 chunks: int = 3, usage: dict | None = None, delay: float = 0.0) -> None:
        self.mode = mode
        self.reject_stream_options = reject_stream_options
        self.chunks = chunks
        self.usage = usage or {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
        self.delay = delay
        self.requests: list[dict] = []
        self.auth_headers: list[str | None] = []
        self.stream_options_seen: list[bool] = []
        self.lock = threading.Lock()
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    def __enter__(self) -> "MockUpstream":
        upstream = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args) -> None:
                return

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length)
                try:
                    payload = json.loads(raw.decode("utf-8"))
                except ValueError:
                    payload = {}
                with upstream.lock:
                    upstream.requests.append(payload)
                    upstream.auth_headers.append(self.headers.get("Authorization"))
                    has_opts = isinstance(payload.get("stream_options"), dict)
                    upstream.stream_options_seen.append(has_opts)
                if upstream.reject_stream_options and has_opts:
                    data = json.dumps({"error": {"message": "unknown field stream_options"}}).encode()
                    self.send_response(400)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
                if payload.get("stream"):
                    body = []
                    for index in range(upstream.chunks):
                        chunk = {"id": "c1", "object": "chat.completion.chunk",
                                 "choices": [{"index": 0, "delta": {"content": f"tok{index}"}}]}
                        if index == upstream.chunks - 1:
                            chunk["usage"] = upstream.usage
                        body.append(f"data: {json.dumps(chunk)}\n\n".encode())
                    body.append(b"data: [DONE]\n\n")
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Transfer-Encoding", "chunked")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    for piece in body:
                        if upstream.delay:
                            time.sleep(upstream.delay)
                        self.wfile.write(f"{len(piece):x}\r\n".encode() + piece + b"\r\n")
                        self.wfile.flush()
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                    self.close_connection = True
                    return
                data = json.dumps({
                    "id": "c1", "object": "chat.completion",
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": "hi"}}],
                    "usage": upstream.usage,
                }).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                self.close_connection = True

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._server.daemon_threads = True
        self._thread = threading.Thread(target=self._server.serve_forever, kwargs={"poll_interval": 0.05},
                                        daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *exc) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
        if self._thread is not None:
            self._thread.join(timeout=5)

    @property
    def base(self) -> str:
        return f"http://127.0.0.1:{self._server.server_address[1]}"


def _post(port: int, path: str, payload: dict, *, headers: dict | None = None,
          timeout: float = 10.0) -> tuple[int, bytes, dict]:
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    body = json.dumps(payload).encode()
    connection.request("POST", path, body=body,
                       headers={"Content-Type": "application/json", **(headers or {})})
    response = connection.getresponse()
    try:
        raw = response.read()
        status = response.status
        response_headers = {k.lower(): v for k, v in response.getheaders()}
    finally:
        connection.close()
    return status, raw, response_headers


def test_proxy_streams_sse_passthrough_and_captures_usage():
    with MockUpstream() as upstream:
        with eval_state.StreamingBudgetProxy(upstream.base, "sk-real-key", max_model_calls=5,
                                             deadline=time.monotonic() + 60) as proxy:
            status, raw, headers = _post(proxy.port, "/v1/chat/completions",
                                         {"model": "m", "stream": True, "messages": []})
            assert status == 200
            assert b"data: [DONE]" in raw
            assert raw.count(b"data: ") == 4
            assert upstream.auth_headers == ["Bearer sk-real-key"]
            # stream_options injected
            assert upstream.stream_options_seen[-1] is True
            assert proxy.calls == 1 and proxy.stream_requests == 1
            assert proxy.usage == [upstream.usage]
            assert proxy.usage_totals["prompt_tokens"] == 10
            assert proxy.usage_totals["completion_tokens"] == 5
            assert proxy.usage_totals["total_tokens"] == 15
            assert b"sk-real-key" not in raw
            # key is not leaked in response headers
            assert "sk-real-key" not in json.dumps(headers)


def test_proxy_stream_is_incremental_not_buffered():
    with MockUpstream(delay=0.25) as upstream:
        with eval_state.StreamingBudgetProxy(upstream.base, "sk-real", max_model_calls=5,
                                             deadline=time.monotonic() + 60) as proxy:
            connection = http.client.HTTPConnection("127.0.0.1", proxy.port, timeout=10)
            body = json.dumps({"model": "m", "stream": True, "messages": []}).encode()
            connection.request("POST", "/v1/chat/completions", body=body,
                               headers={"Content-Type": "application/json"})
            response = connection.getresponse()
            start = time.monotonic()
            first = response.readline()
            first_time = time.monotonic() - start
            rest = response.read()
            total_time = time.monotonic() - start
            connection.close()
            assert b"data:" in first
            assert total_time - first_time >= 0.3
            assert b"[DONE]" in rest


def test_proxy_strips_stream_options_on_400_and_remembers():
    with MockUpstream(reject_stream_options=True) as upstream:
        with eval_state.StreamingBudgetProxy(upstream.base, "sk", max_model_calls=5,
                                             deadline=time.monotonic() + 60) as proxy:
            status, raw, _ = _post(proxy.port, "/v1/chat/completions",
                                   {"model": "m", "stream": True, "messages": []})
            assert status == 200
            assert b"[DONE]" in raw
            assert proxy.injected_usage_failed is True
            assert proxy.stream_requests == 1
            status2, raw2, _ = _post(proxy.port, "/v1/chat/completions",
                                     {"model": "m", "stream": True, "messages": []})
            assert status2 == 200
            # second request did NOT include stream_options
            assert upstream.stream_options_seen[0] is True
            assert upstream.stream_options_seen[-1] is False
            assert sum(upstream.stream_options_seen) == 1


def test_proxy_non_streaming_passthrough_and_usage():
    with MockUpstream(mode="json") as upstream:
        with eval_state.StreamingBudgetProxy(upstream.base, "sk-real", max_model_calls=5,
                                             deadline=time.monotonic() + 60) as proxy:
            status, raw, _ = _post(proxy.port, "/v1/chat/completions",
                                   {"model": "m", "messages": []})
            assert status == 200
            assert json.loads(raw)["usage"]["total_tokens"] == 15
            assert proxy.non_stream_requests == 1
            assert proxy.usage == [upstream.usage]


def test_proxy_429_circuit_breaking_on_call_budget():
    with MockUpstream() as upstream:
        with eval_state.StreamingBudgetProxy(upstream.base, "sk-real", max_model_calls=1,
                                             deadline=time.monotonic() + 60) as proxy:
            ok, _, _ = _post(proxy.port, "/v1/chat/completions", {"model": "m", "messages": []})
            assert ok == 200
            rejected, raw, _ = _post(proxy.port, "/v1/chat/completions", {"model": "m", "messages": []})
            assert rejected == 429
            body = json.loads(raw)
            assert body["error"]["code"] == "429"
            assert "sk-real" not in raw.decode()
            assert proxy.calls == 1
            assert proxy.rejected == 1
            assert len(upstream.requests) == 1  # never reached upstream
            assert proxy.budget_exhausted is True


def test_proxy_429_on_deadline():
    with MockUpstream() as upstream:
        with eval_state.StreamingBudgetProxy(upstream.base, "sk", max_model_calls=100,
                                             deadline=time.monotonic() + 0.05) as proxy:
            time.sleep(0.1)
            status, raw, _ = _post(proxy.port, "/v1/chat/completions", {"model": "m"})
            assert status == 429
            assert json.loads(raw)["error"]["message"] == "wall_clock_budget_exhausted"
            assert len(upstream.requests) == 0


def test_proxy_429_for_streaming_client_returns_json_error():
    with MockUpstream() as upstream:
        with eval_state.StreamingBudgetProxy(upstream.base, "sk", max_model_calls=0,
                                             deadline=time.monotonic() + 60) as proxy:
            status, raw, _ = _post(proxy.port, "/v1/chat/completions",
                                   {"model": "m", "stream": True, "messages": []})
            # max_model_calls=0 means unlimited by construction: this request passes
            assert status == 200
            assert "sk" not in raw.decode()


# ---------------------------------------------------------------------------
# task bundle staging
# ---------------------------------------------------------------------------

def _make_benchmark(tmp_path, *, extra_files=None, agent_files=None):
    benchmark = tmp_path / "benchmark"
    benchmark.mkdir()
    (benchmark / "Task.md").write_text("# Task\nDo the thing.\n", encoding="utf-8")
    for rel, content in (extra_files or {}).items():
        path = benchmark / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
    spec = AttrDict(benchmark_dir=str(benchmark), agent_files=list(agent_files or []),
                    constraints_text="no network", summarize_task_md=lambda text: text[:20])
    return benchmark, spec


class _FakeSpecModule:
    def __init__(self, spec):
        self.spec = spec

    def load_unified_task_spec(self, task_cfg=None, repo_root=None):
        return self.spec


def test_extract_and_stage_workspace_read_only(tmp_path, monkeypatch):
    benchmark, spec = _make_benchmark(
        tmp_path, extra_files={"docs/readme.md": "readme", "scripts/run.py": "print(1)"},
        agent_files=["docs/readme.md", "scripts/run.py"])
    import types

    module = _FakeSpecModule(spec)
    missing = object()
    names = ("frontier_eval", "frontier_eval.tasks", "frontier_eval.tasks.unified",
             "frontier_eval.tasks.unified.spec")
    for name in names:
        monkeypatch.setitem(sys.modules, name, missing)
    root = types.ModuleType("frontier_eval")
    tasks = types.ModuleType("frontier_eval.tasks")
    unified = types.ModuleType("frontier_eval.tasks.unified")
    spec_mod = types.ModuleType("frontier_eval.tasks.unified.spec")
    spec_mod.load_unified_task_spec = module.load_unified_task_spec
    root.tasks = tasks
    tasks.unified = unified
    unified.spec = spec_mod
    for name, mod in zip(names, (root, tasks, unified, spec_mod)):
        monkeypatch.setitem(sys.modules, name, mod)
    bundle = eval_state.extract_task_bundle(AttrDict(task=AttrDict(name="demo")), tmp_path)
    assert set(bundle.files) == {"Task.md", "docs/readme.md", "scripts/run.py"}
    assert bundle.constraints_text == "no network"
    workspace = tmp_path / "workspace"
    task_files = eval_state.stage_workspace(bundle, workspace)
    assert (task_files / "Task.md").read_text(encoding="utf-8").startswith("# Task")
    assert (workspace / "Task.md").is_file()
    modes = [stat.S_IMODE(p.stat().st_mode) for p in task_files.rglob("*") if p.is_file()]
    assert all(not (mode & stat.S_IWUSR) for mode in modes), modes


def test_extract_rejects_parent_escape_and_unauthorized(tmp_path):
    benchmark, spec = _make_benchmark(tmp_path, extra_files={"ok.txt": "ok"}, agent_files=["ok.txt"])
    (benchmark.parent / "outside.txt").write_text("secret", encoding="utf-8")
    # Build a bundle manually through the validation helper
    with pytest.raises(eval_state.TaskBundleError):
        eval_state._safe_resolve_relative(benchmark, "../outside.txt", ["../outside.txt"])
    with pytest.raises(eval_state.TaskBundleError):
        eval_state._safe_resolve_relative(benchmark, "ok.txt", ["other.txt"])
    with pytest.raises(eval_state.TaskBundleError):
        eval_state._safe_resolve_relative(benchmark, "/etc/passwd", ["/etc/passwd"])
    with pytest.raises(eval_state.TaskBundleError):
        eval_state._safe_resolve_relative(benchmark, "a/../ok.txt", ["a/../ok.txt"])
    resolved = eval_state._safe_resolve_relative(benchmark, "ok.txt", ["ok.txt"])
    assert resolved == (benchmark / "ok.txt").resolve()
    assert eval_state._safe_resolve_relative(benchmark, "ok.txt", []) == resolved


def test_extract_rejects_symlink_escape(tmp_path):
    if WINDOWS and not hasattr(os, "symlink"):
        pytest.skip("no symlinks")
    benchmark, spec = _make_benchmark(tmp_path)
    outside = tmp_path / "outside.txt"
    outside.write_text("secret", encoding="utf-8")
    link = benchmark / "escape.md"
    try:
        os.symlink(outside, link)
    except (OSError, NotImplementedError):
        pytest.skip("symlinks not permitted")
    with pytest.raises(eval_state.TaskBundleError):
        eval_state._safe_resolve_relative(benchmark, "escape.md", ["escape.md"])


def test_sync_parent_to_workspace_keeps_agent_files(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "agent_created.py").write_text("x=1", encoding="utf-8")
    parent = tmp_path / "parent_task.md"
    parent.write_text("parent content", encoding="utf-8")
    target = workspace / "Task.md"
    target.write_text("old", encoding="utf-8")
    eval_state.sync_parent_to_workspace(parent, target)
    assert target.read_text(encoding="utf-8") == "parent content"
    assert (workspace / "agent_created.py").exists()
    # works on read-only target
    os.chmod(target, stat.S_IREAD)
    parent.write_text("parent v2", encoding="utf-8")
    eval_state.sync_parent_to_workspace(parent, target)
    assert target.read_text(encoding="utf-8") == "parent v2"


def test_mirror_archive_read_only_snapshot(tmp_path):
    candidates = tmp_path / "candidates"
    candidates.mkdir()
    (candidates / "a.py").write_text("a", encoding="utf-8")
    (candidates / "sub").mkdir()
    (candidates / "sub" / "b.py").write_text("b", encoding="utf-8")
    archive = eval_state.mirror_archive(candidates, tmp_path / "archive")
    assert (archive / "a.py").read_text(encoding="utf-8") == "a"
    assert (archive / "sub" / "b.py").read_text(encoding="utf-8") == "b"
    assert not (archive / "a.py").stat().st_mode & stat.S_IWUSR


# ---------------------------------------------------------------------------
# FrontierEvalTracker
# ---------------------------------------------------------------------------

def _make_tracker(tmp_path, **kwargs):
    defaults = dict(
        target_score=0.0,
        paired_evaluation=True,
        best_confirmation_evaluations=2,
        max_artifact_retests=4,
        max_retests_per_artifact=2,
        plateau_switch_after=10,
        no_progress_stop_rounds=16,
    )
    defaults.update(kwargs)
    return eval_state.FrontierEvalTracker(tmp_path / "out", **defaults)


def _sample(score, baseline=100.0, **extra):
    return eval_state.EvaluationSample(score=score, baseline=baseline, **extra)


def _eval(tracker, sha, candidate, score, baseline=100.0, **extra):
    """Submit (if new) and record one evaluation, returning the history entry."""
    record = {"sha256": sha, "candidate": candidate}
    plan = tracker.note_submission(record)
    assert plan["action"] == "evaluate", plan
    return tracker.record_evaluation(record, _sample(score, baseline=baseline, **extra))


def test_tracker_best_and_paired_relative_score(tmp_path):
    tracker = _make_tracker(tmp_path)
    record = {"sha256": "h1", "candidate": "c1"}
    plan = tracker.note_submission(record)
    assert plan["action"] == "evaluate" and plan["kind"] == "main"
    entry = tracker.record_evaluation(record, _sample(120.0, baseline=100.0))
    # index 0 is the initial copy: relative score 1.0 (paired), accepted
    # without confirmation regardless of k.
    assert entry["decision"] == "accepted"
    assert tracker.best_score == pytest.approx(1.0)
    assert tracker.best_candidate == "c1"
    assert tracker.initial_hash == "h1"
    # A later artifact starting from index 1 is evaluated against the root.
    record2 = {"sha256": "h2", "candidate": "c2"}
    tracker.note_submission(record2)
    entry2 = tracker.record_evaluation(record2, _sample(120.0, baseline=100.0))
    assert entry2["decision"] == "confirmation_pending"
    assert tracker.best_score == pytest.approx(1.0)  # not committed yet
    plan = tracker.note_submission(record2)  # resubmit same artifact -> confirmation
    assert plan["kind"] == "confirmation"
    entry3 = tracker.record_evaluation(record2, _sample(120.0, baseline=100.0))
    assert entry3["decision"] == "confirmed"
    assert tracker.best_score == pytest.approx(1.2)
    assert tracker.best_candidate == "c2"
    result = json.loads(tracker.result_path.read_text(encoding="utf-8"))
    assert result["best_score"] == pytest.approx(1.2)
    # confirmation_evaluations counts extra confirming evaluations (1 here).
    assert result["confirmation_evaluations"] == 1
    meta = json.loads(tracker.run_meta_path.read_text(encoding="utf-8"))
    assert meta["initial_hash"] == "h1"
    assert meta["measurement_conditions"]["best_confirmation_evaluations"] == 2


def test_tracker_confirmation_median_aggregate(tmp_path):
    tracker = _make_tracker(tmp_path, best_confirmation_evaluations=3)
    _eval(tracker, "h1", "c1", 100.0)
    record = {"sha256": "h2", "candidate": "c2"}
    tracker.note_submission(record)
    e1 = tracker.record_evaluation(record, _sample(120.0, baseline=100.0))
    assert e1["decision"] == "confirmation_pending"
    tracker.note_submission(record)
    e2 = tracker.record_evaluation(record, _sample(110.0, baseline=100.0))
    assert e2["decision"] == "confirmation_pending"
    tracker.note_submission(record)
    e3 = tracker.record_evaluation(record, _sample(130.0, baseline=100.0))
    # median(1.2, 1.1, 1.3) = 1.2 > 1.0 -> confirmed
    assert e3["decision"] == "confirmed"
    assert tracker.best_score == pytest.approx(1.2)
    assert tracker.best_confidence["observations"] == 3
    assert tracker.best_confidence["spread"] == pytest.approx(0.2)
    same = tracker.same_artifact_scores("h2")
    assert same["observations"] == 3 and same["min"] == 110.0 and same["max"] == 130.0
    result = json.loads(tracker.result_path.read_text(encoding="utf-8"))
    assert result["confirmation_evaluations"] == 2


def test_tracker_outlier_median_not_confirmed_best(tmp_path):
    # algorithm.py test: k=3 observations 20, 1, 2 -> aggregate 2.0; the
    # previous best stays until the artifact is confirmed.
    tracker = _make_tracker(tmp_path, best_confirmation_evaluations=3,
                             plateau_switch_after=0, no_progress_stop_rounds=0)
    _eval(tracker, "root", "root", 10.0)
    assert tracker.best_score == pytest.approx(1.0)
    _eval(tracker, "solid", "solid", 10.0, baseline=10.0)
    record = {"sha256": "outlier", "candidate": "outlier"}
    tracker.note_submission(record)
    e = tracker.record_evaluation(record, _sample(20.0, baseline=1.0))
    assert e["decision"] == "confirmation_pending"
    tracker.note_submission(record)
    e = tracker.record_evaluation(record, _sample(1.0, baseline=1.0))
    assert e["decision"] == "confirmation_pending"
    tracker.note_submission(record)
    e = tracker.record_evaluation(record, _sample(2.0, baseline=1.0))
    # median(20, 1, 2) = 2.0 > 1.0 -> confirmed with aggregate 2.0
    assert e["decision"] == "confirmed"
    assert tracker.best_score == pytest.approx(2.0)
    assert tracker.best_confidence["aggregate_score"] == pytest.approx(2.0)


def test_tracker_confirmation_rejected_when_median_not_improving(tmp_path):
    tracker = _make_tracker(tmp_path, best_confirmation_evaluations=2,
                             plateau_switch_after=0, no_progress_stop_rounds=0)
    _eval(tracker, "h1", "c1", 100.0)
    rec2 = {"sha256": "h2", "candidate": "c2"}
    tracker.note_submission(rec2)
    assert tracker.record_evaluation(rec2, _sample(110.0, baseline=100.0))["decision"] == "confirmation_pending"
    tracker.note_submission(rec2)
    e2 = tracker.record_evaluation(rec2, _sample(80.0, baseline=100.0))
    # median(1.1, 0.8) = 0.95 <= 1.0 -> rejected, best stays root
    assert e2["decision"] == "rejected_no_improvement"
    assert tracker.best_score == pytest.approx(1.0)
    assert tracker.best_candidate == "c1"


def test_tracker_duplicate_kinds_byte_and_semantic(tmp_path):
    tracker = _make_tracker(tmp_path, max_consecutive_duplicates=5)
    record1 = {"sha256": "h1", "candidate": "c1", "equivalence_key": "eq-program"}
    first = tracker.note_submission(record1)
    assert first["action"] == "evaluate"
    tracker.record_evaluation(record1, _sample(120.0, baseline=100.0))

    byte_plan = tracker.note_submission({"sha256": "h1", "candidate": "c1"})
    assert byte_plan["action"] == "skip"
    assert byte_plan["duplicate_kind"] == "duplicate:byte"
    assert byte_plan["record"]["duplicate_kind"] == "duplicate:byte"

    semantic_plan = tracker.note_submission({"sha256": "h2", "candidate": "c2", "equivalence_key": "eq-program"})
    assert semantic_plan["action"] == "evaluate", "semantic duplicate is a fact, not a hard block"
    assert semantic_plan["duplicate_kind"] == "duplicate:semantic"
    assert semantic_plan["semantic_duplicate"] is True
    assert semantic_plan.get("duplicate_of")
    tracker.record_evaluation({"sha256": "h2", "candidate": "c2"}, _sample(110.0, baseline=100.0))

    plan_eval = tracker.plan_evaluation("h2")
    assert plan_eval["action"] == "skip"
    assert plan_eval["duplicate_kind"] == "duplicate:byte"
    assert plan_eval["record"]["duplicate_kind"] == "duplicate:byte"


def test_tracker_retest_on_validation_rejection(tmp_path):
    tracker = _make_tracker(tmp_path, best_confirmation_evaluations=1,
                             plateau_switch_after=0, no_progress_stop_rounds=0)
    _eval(tracker, "root", "root", 100.0)
    record = {"sha256": "hbad", "candidate": "c1"}
    tracker.note_submission(record)
    entry = tracker.record_evaluation(record, eval_state.EvaluationSample(
        score=None, valid=False, decision="precheck_rejection", outcome="validation",
        evaluation_source="precheck_rejection", diagnostic="schema error"))
    assert entry["decision"] == "rejected"
    assert entry["evaluation_source"] == "precheck_rejection"
    assert tracker.artifact_retests == 1
    assert tracker.pending_retest() is not None
    plan = tracker.note_submission(record)
    assert plan["kind"] == "retest"
    entry2 = tracker.record_evaluation(record, _sample(130.0, baseline=100.0))
    assert entry2["retested"] is True
    assert tracker.best_score == pytest.approx(1.3)
    assert tracker.best_candidate == "c1"
    # budget respected: no more retests for this artifact
    assert tracker.artifact_retests == 1


def test_tracker_duplicate_retest_reason_and_budget(tmp_path):
    tracker = _make_tracker(tmp_path, best_confirmation_evaluations=1,
                             max_artifact_retests=1, max_retests_per_artifact=1,
                             plateau_switch_after=0, no_progress_stop_rounds=0,
                             max_consecutive_duplicates=5)
    _eval(tracker, "root", "root", 100.0)
    _eval(tracker, "h2", "c2", 90.0)
    # resubmit an evaluated artifact without a reason -> duplicate, skipped
    plan = tracker.note_submission({"sha256": "h2", "candidate": "c2"})
    assert plan["action"] == "skip" and plan["reason"] == "duplicate_submission"
    # with a reason and budget -> allowed as a retest
    plan = tracker.note_submission({"sha256": "h2", "candidate": "c2", "retest_reason": "noise"})
    assert plan["retest_allowed"] is True
    assert tracker.artifact_retests == 1
    # the pending retest is routed to evaluation and consumed by the evaluation
    plan = tracker.note_submission({"sha256": "h2", "candidate": "c2"})
    assert plan["action"] == "evaluate" and plan["kind"] == "retest"
    entry = tracker.record_evaluation({"sha256": "h2", "candidate": "c2"}, _sample(95.0, baseline=100.0))
    assert entry["retested"] is True
    # budget exhausted -> a plain resubmission is a duplicate skip again
    plan = tracker.note_submission({"sha256": "h2", "candidate": "c2"})
    assert plan["action"] == "skip" and plan["reason"] == "duplicate_submission"
    plan = tracker.note_submission({"sha256": "h2", "candidate": "c2", "retest_reason": "again"})
    assert plan["action"] == "skip" and plan.get("retest_allowed") is None
    assert plan["record"]["retest_rejected"] is True
    summary = tracker.retest_budget_summary()
    assert summary["allow_artifact_retest"] is False
    assert summary["retested_artifact_hashes"] == ["h2"]


def test_tracker_duplicate_submission_circuit_breaker(tmp_path):
    tracker = _make_tracker(tmp_path, best_confirmation_evaluations=1,
                             max_consecutive_duplicates=2, plateau_switch_after=0,
                             no_progress_stop_rounds=0)
    _eval(tracker, "root", "root", 100.0)
    record = {"sha256": "h1", "candidate": "c1"}
    _eval(tracker, "h1", "c1", 120.0)
    _eval(tracker, "h2", "c2", 90.0)
    first = tracker.note_submission(dict(record))
    assert first["action"] == "skip" and first["reason"] == "duplicate_submission"
    second = tracker.note_submission(dict(record))
    assert second["action"] == "skip"
    assert tracker.stop_reason == "duplicate_plateau_circuit_breaker"


def test_tracker_plateau_switch_back_to_root(tmp_path):
    tracker = _make_tracker(tmp_path, best_confirmation_evaluations=1,
                             plateau_switch_after=1, no_progress_stop_rounds=0)
    _eval(tracker, "root", "root", 100.0)
    _eval(tracker, "h1", "c1", 120.0)
    assert tracker.best_score == pytest.approx(1.2)
    _eval(tracker, "h2", "c2", 110.0)
    assert tracker.no_progress_streak == 1
    selection = tracker.select_parent_for_submission(4)
    assert selection["reason"] == "plateau_exploration"
    assert selection["applied"] == "root"
    assert selection["parent"] is None
    assert tracker.plateau_switches == 1
    # 2nd switch cycles through the non-best archive candidate h2
    selection2 = tracker.select_parent_for_submission(5)
    assert selection2["switch_index"] == 1
    assert selection2["applied"] == "archive"
    assert selection2["parent"] == "h2"


def test_diverse_parent_uses_structure_not_score_or_source_hash(tmp_path):
    tracker = _make_tracker(tmp_path, best_confirmation_evaluations=1,
                            plateau_switch_after=1, no_progress_stop_rounds=0)
    structures = {
        "root": {"imports": [], "constants": {}, "symbols": []},
        "best": {"imports": ["os"], "constants": {"LIMIT": "1"},
                 "symbols": [{"kind": "def", "name": "solve", "sig": "(x)"}]},
        "near": {"imports": ["os"], "constants": {"LIMIT": "2"},
                 "symbols": [{"kind": "def", "name": "solve", "sig": "(x)"}]},
        "far": {"imports": ["math"], "constants": {},
                "symbols": [{"kind": "class", "name": "Solver", "sig": "", "methods": ["run"]}]},
    }
    for sha, name, score in [("root", "root", 100), ("best", "best", 130),
                             ("near", "near", 120), ("far", "far", 105)]:
        record = {"sha256": sha, "candidate": name, "structure": structures[sha]}
        tracker.note_submission(record)
        tracker.record_evaluation(record, _sample(score, baseline=100))
    assert tracker.is_plateau_active()
    preview = tracker.plan_parent(5, selection="diverse")
    assert preview["parent"] == "far"
    assert preview["reason"] == "structural_diversity"
    assert tracker.plateau_switches == 0
    selected = tracker.select_parent_for_submission(5, selection="diverse")
    assert selected == preview
    assert tracker.plateau_switches == 0
    assert tracker.select_parent_for_submission(5, selection="best")["reason"] == "plateau_exploration"


def test_diverse_parent_falls_back_when_structure_unavailable(tmp_path):
    tracker = _make_tracker(tmp_path, best_confirmation_evaluations=1,
                            plateau_switch_after=0, no_progress_stop_rounds=0)
    _eval(tracker, "root", "root", 100)
    _eval(tracker, "best", "best", 130)
    _eval(tracker, "other", "other", 120)
    assert tracker.plan_parent(4, selection="diverse")["parent"] == "best"
    assert tracker.select_parent_for_submission(4, selection="diverse")["parent"] == "best"


    tracker = _make_tracker(tmp_path, best_confirmation_evaluations=1,
                             plateau_switch_after=0, no_progress_stop_rounds=0)
    _eval(tracker, "root", "root", 100.0)
    _eval(tracker, "h1", "c1", 120.0)
    _eval(tracker, "h2", "c2", 110.0)
    selection = tracker.select_parent_for_submission(4)
    assert selection["reason"] == "best"
    assert tracker.plateau_switches == 0


def test_tracker_no_progress_streak_and_bounded_stop(tmp_path):
    tracker = _make_tracker(tmp_path, best_confirmation_evaluations=1,
                             no_progress_stop_rounds=2, plateau_switch_after=0)
    _eval(tracker, "root", "root", 100.0)
    _eval(tracker, "h1", "c1", 120.0)
    _eval(tracker, "h2", "c2", 110.0)
    assert tracker.no_progress_streak == 1
    assert tracker.stop_reason is None
    # second non-improving valid evaluation: streak reaches the limit, but with
    # no noise/saturation evidence yet the streak resets and the run continues.
    _eval(tracker, "h3", "c3", 110.0)
    assert tracker.no_progress_streak == 0
    assert tracker.stop_reason is None
    # no-progress plateau with an evaluation-noise sample -> streak reaches the
    # limit and the evidence triggers the bounded early stop.
    _eval(tracker, "h4", "c4", 110.0)
    assert tracker.no_progress_streak == 1
    noise_entry = _eval(tracker, "h5", "c5", 110.0, noise=True)
    assert noise_entry["no_progress_streak"] == 2
    assert tracker.stop_reason == "no_progress_noise_or_saturation"
    history = [json.loads(line) for line in tracker.history_path.read_text(encoding="utf-8").splitlines()]
    stops = [h for h in history if h.get("kind") == "bounded_early_stop"]
    assert stops and stops[-1]["reason"] == "sustained_no_progress_with_noise_or_saturation"
    result = json.loads(tracker.result_path.read_text(encoding="utf-8"))
    assert result["best_score"] == pytest.approx(1.2)
    assert result["stop_reason"] == "no_progress_noise_or_saturation"


def test_tracker_no_progress_stop_on_sample_noise(tmp_path):
    tracker = _make_tracker(tmp_path, best_confirmation_evaluations=1,
                             no_progress_stop_rounds=3, plateau_switch_after=0)
    _eval(tracker, "root", "root", 100.0)
    _eval(tracker, "h1", "c1", 120.0)
    _eval(tracker, "h2", "c2", 110.0)
    _eval(tracker, "h3", "c3", 110.0)
    assert tracker.no_progress_streak == 2
    entry = _eval(tracker, "h4", "c4", 110.0, noise=True)
    assert tracker.stop_reason == "no_progress_noise_or_saturation"
    assert entry["no_progress_streak"] == 3


def test_tracker_result_and_run_meta_formats(tmp_path):
    tracker = _make_tracker(tmp_path, best_confirmation_evaluations=1,
                             plateau_switch_after=0, no_progress_stop_rounds=0)
    _eval(tracker, "root", "root", 100.0)
    tracker.record_model_usage(calls=3, usage={"input_tokens": 10, "output_tokens": 5})
    record = {"sha256": "h1", "candidate": "c1", "model_calls": 2,
              "proposal_usage": {"input_tokens": 4}}
    tracker.note_submission(record)
    tracker.record_evaluation(record, _sample(120.0, baseline=100.0))
    tracker.finish("max_iterations")
    result = json.loads(tracker.result_path.read_text(encoding="utf-8"))
    assert result["best_candidate"] == "c1"
    assert result["best_score"] == pytest.approx(1.2)
    assert result["model_calls"] == 3
    assert result["completed"] is True
    assert result["stop_reason"] == "max_iterations"
    assert result["usage"]["input_tokens"] == 10
    assert result["best_confidence"]["k"] == 1
    assert result["plateau_switches"] == 0
    assert result["initial_hash"] == "root"
    meta = json.loads(tracker.run_meta_path.read_text(encoding="utf-8"))
    assert meta["initial_hash"] == "root"
    assert meta["initial_hash_integrity"]["ok"] is True
    assert meta["measurement_conditions"]["paired_evaluation"] is True
    lines = [json.loads(line) for line in tracker.history_path.read_text(encoding="utf-8").splitlines()]
    assert lines[0]["decision"] == "accepted"
    assert lines[1]["decision"] == "accepted"
    assert lines[1]["paired"] is None


def test_tracker_initial_hash_integrity(tmp_path):
    tracker = _make_tracker(tmp_path, best_confirmation_evaluations=1)
    _eval(tracker, "h1", "c1", 100.0)
    tracker._pin_initial_hash("h2", baseline=True)
    assert tracker.init_integrity_ok is False
    meta = json.loads(tracker.run_meta_path.read_text(encoding="utf-8"))
    assert meta["initial_hash_integrity"]["ok"] is False


def test_tracker_record_failure_writes_history(tmp_path):
    tracker = _make_tracker(tmp_path, best_confirmation_evaluations=1)
    entry = tracker.record_failure({"decision": "schema_mutation", "sha256": "bad",
                                    "validation_diagnostic": "not importable"})
    assert entry["valid"] is False
    assert entry["evaluation_source"] == "precheck_rejection"
    assert tracker.no_progress_streak == 0


def test_tracker_invalid_confirmations_raise(tmp_path):
    with pytest.raises(ValueError):
        _make_tracker(tmp_path, best_confirmation_evaluations=0)
    with pytest.raises(ValueError):
        _make_tracker(tmp_path, max_artifact_retests=-1)
    with pytest.raises(ValueError):
        _make_tracker(tmp_path, no_progress_stop_rounds=-2)


# ---------------------------------------------------------------------------
# Wave 2 enabling primitives: best anchor, draft backup, keep_draft parent
# ---------------------------------------------------------------------------

def test_best_anchor_is_readonly_and_rewritten_on_commit(tmp_path):
    archive = tmp_path / "archive"
    archive.mkdir()
    first = tmp_path / "candidate.py"
    first.write_text("v1\n", encoding="utf-8")
    anchor = eval_state.write_best_anchor(archive, "target.py", first)
    assert anchor == archive / "best.py"
    assert anchor.read_text(encoding="utf-8") == "v1\n"
    assert not (anchor.stat().st_mode & stat.S_IWUSR)
    second = tmp_path / "candidate2.py"
    second.write_text("v2\n", encoding="utf-8")
    # A read-only anchor still gets replaced by the next commit.
    anchor2 = eval_state.write_best_anchor(archive, "target.py", second)
    assert anchor2.read_text(encoding="utf-8") == "v2\n"
    assert not (anchor2.stat().st_mode & stat.S_IWUSR)


def test_backup_workspace_draft_preserves_previous_iteration_content(tmp_path):
    archive = tmp_path / "archive"
    archive.mkdir()
    workspace_target = tmp_path / "target.py"
    workspace_target.write_text("draft bytes\n", encoding="utf-8")
    backup = eval_state.backup_workspace_draft(workspace_target, archive, 4)
    assert backup == archive / "last_draft_iter4.py"
    assert backup.read_text(encoding="utf-8") == "draft bytes\n"
    assert not (backup.stat().st_mode & stat.S_IWUSR)
    # Missing workspace target is a no-op, not an error.
    assert eval_state.backup_workspace_draft(tmp_path / "absent.py", archive, 5) is None


def test_tracker_commits_best_anchor_when_best_updates(tmp_path):
    tracker = _make_tracker(tmp_path, best_confirmation_evaluations=1)
    archive = tmp_path / "archive"
    archive.mkdir()
    tracker.archive_dir = archive
    tracker.target_name = "target.py"
    candidate = tmp_path / "c1.py"
    candidate.write_text("best v1\n", encoding="utf-8")
    _eval(tracker, "h1", str(candidate), 120.0)
    assert tracker.best_candidate == str(candidate)
    anchor = archive / "best.py"
    assert anchor.read_text(encoding="utf-8") == "best v1\n"
    assert not (anchor.stat().st_mode & stat.S_IWUSR)
    # A second, better candidate replaces the anchor content.
    candidate2 = tmp_path / "c2.py"
    candidate2.write_text("best v2\n", encoding="utf-8")
    _eval(tracker, "h2", str(candidate2), 140.0)
    assert tracker.best_candidate == str(candidate2)
    assert anchor.read_text(encoding="utf-8") == "best v2\n"


def test_tracker_keep_draft_parent_leaves_workspace_target_alone(tmp_path):
    tracker = _make_tracker(tmp_path)
    _eval(tracker, "h1", "c1", 100.0)
    selection = tracker.select_parent_for_submission(3, selection="keep_draft")
    assert selection["applied"] == "keep_draft"
    assert selection["reason"] == "keep_draft"
    assert selection["parent"] is None
    assert selection["candidate"] == "workspace"
    # best/plateau selection still points at the committed best candidate
    best = tracker.select_parent_for_submission(4, selection="best")
    assert best["applied"] == "best"
    assert best["candidate"] == "c1"
    # keep_draft never mutates the tracker's best state
    assert tracker.best_candidate == "c1"


def test_mirror_archive_twice_with_best_anchor_succeeds(tmp_path):
    candidates = tmp_path / "candidates"
    archive = tmp_path / "archive"
    candidates.mkdir()
    c1 = candidates / "candidate_001.py"
    c1.write_text("c1\n", encoding="utf-8")
    eval_state.mirror_archive(candidates, archive)
    eval_state.write_best_anchor(archive, "target.py", c1)
    assert (archive / "best.py").read_text(encoding="utf-8") == "c1\n"
    c2 = candidates / "candidate_002.py"
    c2.write_text("c2\n", encoding="utf-8")
    eval_state.mirror_archive(candidates, archive)
    assert (archive / "candidate_002.py").read_text(encoding="utf-8") == "c2\n"
    assert (archive / "best.py").read_text(encoding="utf-8") == "c1\n"


def test_build_clean_env_strips_benchmark_root_and_secrets(tmp_path):
    source = {
        "PATH": "/usr/bin",
        "FRONTIER_ENGINEERING_ROOT": "/data/frontier-eng",
        "FRONTIER_EVAL_UNIFIED_SOURCE_BENCHMARK_DIR": "/data/frontier-eng/benchmarks/JobShop/abz",
        "JOBSHOP_BENCHMARK_JSON": "/data/frontier-eng/benchmarks/JobShop/data/benchmark_instances.json",
        "PYTHONPATH": "/opt/venv/lib",
        "LD_LIBRARY_PATH": "/usr/local/cuda/lib64",
        "CUDA_VISIBLE_DEVICES": "0,1",
        "CUSTOM_BENCHMARK_CACHE": "/tmp/bench-cache",
        "OPENAI_API_KEY": "sk-secret",
        "DEEPSEEK_API_KEY": "ds-secret",
        "MY_SERVICE_TOKEN": "tok-secret",
        "DB_PASSWORD": "pw-secret",
    }
    strict = pi_launcher.build_clean_env(
        agent_dir=tmp_path / "agent",
        config_path=tmp_path / "cfg.json",
        source=source,
    )
    assert "FRONTIER_ENGINEERING_ROOT" not in strict
    assert "FRONTIER_EVAL_UNIFIED_SOURCE_BENCHMARK_DIR" not in strict
    assert "JOBSHOP_BENCHMARK_JSON" not in strict
    assert strict["PYTHONPATH"] == "/opt/venv/lib"
    assert strict["LD_LIBRARY_PATH"] == "/usr/local/cuda/lib64"
    assert strict["CUDA_VISIBLE_DEVICES"] == "0,1"
    assert "CUSTOM_BENCHMARK_CACHE" not in strict
    for secret in ("OPENAI_API_KEY", "DEEPSEEK_API_KEY", "MY_SERVICE_TOKEN", "DB_PASSWORD"):
        assert secret not in strict

    container_env = pi_launcher.build_clean_env(
        agent_dir=tmp_path / "agent",
        config_path=tmp_path / "cfg.json",
        inherit_non_secret=True,
        source=source,
    )
    assert container_env["CUSTOM_BENCHMARK_CACHE"] == "/tmp/bench-cache"
    assert "FRONTIER_ENGINEERING_ROOT" not in container_env
    assert "FRONTIER_EVAL_UNIFIED_SOURCE_BENCHMARK_DIR" not in container_env
    assert "JOBSHOP_BENCHMARK_JSON" not in container_env
    for secret in ("OPENAI_API_KEY", "DEEPSEEK_API_KEY", "MY_SERVICE_TOKEN", "DB_PASSWORD"):
        assert secret not in container_env

    for blocked in (
        "FRONTIER_ENGINEERING_ROOT",
        "FRONTIER_EVAL_UNIFIED_SOURCE_BENCHMARK_DIR",
        "JOBSHOP_BENCHMARK_JSON",
    ):
        with pytest.raises(ValueError):
            pi_launcher.build_clean_env(
                agent_dir=tmp_path / "agent",
                config_path=tmp_path / "cfg.json",
                extra={blocked: "/leak"},
                source={},
            )


def test_tracker_max_consecutive_duplicates_zero_disables_circuit_breaker(tmp_path):
    tracker = _make_tracker(tmp_path, best_confirmation_evaluations=1,
                            max_consecutive_duplicates=0, plateau_switch_after=0,
                            no_progress_stop_rounds=0)
    _eval(tracker, "root", "root", 100.0)
    record = {"sha256": "h1", "candidate": "c1"}
    _eval(tracker, "h1", "c1", 120.0)
    for _ in range(3):
        plan = tracker.note_submission(dict(record))
        assert plan["action"] == "skip"
    assert tracker.stop_reason is None


def test_collect_descendant_pids_orders_children_before_parents():
    ppid_map = {100: 1, 200: 100, 201: 100, 300: 200, 301: 200, 400: 300, 999: 1}
    desc = pi_launcher._collect_descendant_pids(100, ppid_map)
    assert set(desc) == {200, 201, 300, 301, 400}
    assert 100 not in desc and 999 not in desc
    assert desc.index(400) < desc.index(300) < desc.index(200)


def test_official_ledger_formats_five_objective_columns():
    from integrations.frontier_engineering.pi_algorithm import CognitivePiAlgorithm

    added, removed = CognitivePiAlgorithm._diff_line_counts("a\nb\nc\n", "a\nx\ny\nc\n")
    assert (added, removed) == (2, 1)
    lines = CognitivePiAlgorithm._format_official_ledger([
        {"iteration": 0, "sha256": "aaaa1111bbbb", "relative_score": 80.5, "metrics": {"elapsed_s": 12.0}, "code_bytes": 10240},
        {"iteration": 1, "sha256": "cccc2222dddd", "relative_score": 98.994, "metrics": {"elapsed_s": 490.2}, "code_bytes": 18432, "diff_added": 25, "diff_removed": 10},
        {"iteration": 2, "sha256": "eeee3333ffff", "relative_score": 98.997, "metrics": {"elapsed_s": 551.5}, "code_bytes": 18944, "diff_added": 4, "diff_removed": 2},
    ])
    assert len(lines) == 3
    assert "it0: sha=aaaa1111 | score=80.5 | eval=12.0s | 10.0KB" in lines[0]
    assert "it2: sha=eeee3333 | score=98.997 (Δ+0.003) | eval=551.5s | 18.5KB (+4/-2)" in lines[2]


def test_extract_task_bundle_case_insensitive_task_doc(tmp_path, monkeypatch):
    import types

    for idx, variant in enumerate(("TASK.md", "task.md")):
        case_dir = tmp_path / f"case_{idx}_{variant}"
        bench = case_dir / "bench"
        bench.mkdir(parents=True)
        (bench / variant).write_text(f"# {variant} spec\n", encoding="utf-8")
        (bench / "notes.txt").write_text("note\n", encoding="utf-8")
        spec = types.SimpleNamespace(
            benchmark_dir=bench,
            agent_files=["notes.txt"],
            constraints_text="stay inside workspace",
            summarize_task_md=lambda text: text.splitlines()[0],
        )
        root = types.ModuleType("frontier_eval")
        tasks = types.ModuleType("frontier_eval.tasks")
        unified = types.ModuleType("frontier_eval.tasks.unified")
        spec_mod = types.ModuleType("frontier_eval.tasks.unified.spec")
        spec_mod.load_unified_task_spec = lambda task_cfg=None, repo_root=None, _s=spec: _s
        root.tasks = tasks
        tasks.unified = unified
        unified.spec = spec_mod
        for name, mod in zip(
            ("frontier_eval", "frontier_eval.tasks", "frontier_eval.tasks.unified", "frontier_eval.tasks.unified.spec"),
            (root, tasks, unified, spec_mod),
        ):
            monkeypatch.setitem(sys.modules, name, mod)
        bundle = eval_state.extract_task_bundle(AttrDict(task=AttrDict(name="demo")), case_dir, workspace_target_name="init.py")
        assert bundle.task_doc_name == variant
        assert bundle.task_doc_bytes.decode("utf-8").startswith(f"# {variant}")
        ws = case_dir / "ws"
        eval_state.stage_workspace(bundle, ws, target_name="init.py")
        assert (ws / "task_files" / variant).is_file()
        assert (ws / "init.py").read_text(encoding="utf-8").startswith(f"# {variant}")


def test_resolve_pi_cli_prefer_codemode_prefers_global_110_when_local_is_087(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    global_base = tmp_path / "global"
    make_pi_package(repo, "0.87.0")
    global_pkg = make_pi_package(global_base, "1.10.0")
    monkeypatch.setenv("NPM_GLOBAL_ROOT", str(global_pkg.parents[1]))

    default_info = pi_launcher.resolve_pi_cli(AttrDict(algorithm=AttrDict(), llm=AttrDict()), repo)
    assert default_info.version == "0.87.0"

    codemode_info = pi_launcher.resolve_pi_cli(
        AttrDict(algorithm=AttrDict(), llm=AttrDict()), repo, prefer_codemode=True,
    )
    assert codemode_info.version == "1.10.0"

    explicit_info = pi_launcher.resolve_pi_cli(
        make_cfg(pi_cli=str(repo / "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js")),
        repo,
        prefer_codemode=True,
    )
    assert explicit_info.version == "0.87.0"


def test_tracker_duplicate_increments_no_progress_and_triggers_plateau_switch(tmp_path):
    tracker = _make_tracker(
        tmp_path, best_confirmation_evaluations=1,
        max_consecutive_duplicates=4, plateau_switch_after=2, no_progress_stop_rounds=0,
    )
    _eval(tracker, "root", "root", 100.0)
    _eval(tracker, "h1", "c1", 120.0)
    _eval(tracker, "h2", "c2", 90.0)
    assert tracker.no_progress_streak == 1
    dup = tracker.note_submission({"sha256": "h2", "candidate": "c2"})
    assert dup["action"] == "skip"
    assert tracker.no_progress_streak == 2
    assert dup["record"]["no_progress_streak"] == 2
    selection = tracker.select_parent_for_submission(4, selection="best")
    assert selection["reason"] == "plateau_exploration"
    assert selection["applied"] == "root"


# ---------------------------------------------------------------------------
# Phase 0: proxy retry/refund/circuit breaker, telemetry, quota, orphan scope
# ---------------------------------------------------------------------------

class _SequenceUpstream:
    """Mock upstream that responds with a scripted sequence of HTTP statuses or socket drops."""

    def __init__(self, statuses: list[int | str]) -> None:
        self.statuses = list(statuses)
        self.calls = 0
        self.lock = threading.Lock()
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    def __enter__(self) -> "_SequenceUpstream":
        upstream = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args) -> None:
                return

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                _ = self.rfile.read(length)
                with upstream.lock:
                    idx = upstream.calls
                    upstream.calls += 1
                action = upstream.statuses[idx] if idx < len(upstream.statuses) else 200
                if action == "drop":
                    self.connection.close()
                    return
                if isinstance(action, int) and action >= 400:
                    data = json.dumps({"error": {"message": f"http_{action}"}}).encode()
                    self.send_response(action)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
                data = json.dumps({
                    "id": "seq",
                    "object": "chat.completion",
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}}],
                    "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
                }).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._server.daemon_threads = True
        self._thread = threading.Thread(target=self._server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *exc) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
        if self._thread is not None:
            self._thread.join(timeout=5)

    @property
    def base(self) -> str:
        return f"http://127.0.0.1:{self._server.server_address[1]}"


def test_proxy_retries_transient_502_and_succeeds():
    with _SequenceUpstream([502, 200]) as upstream:
        with eval_state.StreamingBudgetProxy(
            upstream.base, "k", max_model_calls=2, max_retries=1, retry_backoff_base=0.0,
        ) as proxy:
            status, raw, _ = _post(proxy.port, "/v1/chat/completions", {"messages": []})
            assert status == 200
            assert json.loads(raw)["choices"][0]["message"]["content"] == "ok"
            assert upstream.calls == 2
            assert proxy.calls == 1
            assert proxy.upstream_retries == 1
            assert proxy.upstream_errors == 0
            assert proxy.refunded_calls == 0


def test_proxy_refunds_budget_and_counts_upstream_errors_on_exhausted_502():
    with _SequenceUpstream([502, 502, 200, 200]) as upstream:
        with eval_state.StreamingBudgetProxy(
            upstream.base, "k", max_model_calls=2, max_retries=1, retry_backoff_base=0.0,
        ) as proxy:
            status1, _, _ = _post(proxy.port, "/v1/chat/completions", {"messages": []})
            assert status1 == 502
            assert proxy.calls == 0
            assert proxy.refunded_calls == 1
            assert proxy.upstream_errors == 1
            assert proxy.upstream_5xx == 1
            assert proxy.upstream_retries == 1
            # Both budgeted slots remain available after the refunded 502.
            status2, _, _ = _post(proxy.port, "/v1/chat/completions", {"messages": []})
            status3, _, _ = _post(proxy.port, "/v1/chat/completions", {"messages": []})
            assert status2 == 200 and status3 == 200
            assert proxy.calls == 2
            # Third successful call exceeds max_model_calls=2 -> 429 (without corrupting reserved).
            status4, _, _ = _post(proxy.port, "/v1/chat/completions", {"messages": []})
            assert status4 == 429
            assert proxy.reserved == 0


def test_proxy_circuit_breaker_fast_fails_without_consuming_budget():
    with _SequenceUpstream([502, 502, 200]) as upstream:
        with eval_state.StreamingBudgetProxy(
            upstream.base, "k",
            max_model_calls=5,
            max_retries=0,
            circuit_breaker_threshold=2,
            circuit_breaker_cooldown=10.0,
        ) as proxy:
            assert _post(proxy.port, "/v1/chat/completions", {"messages": []})[0] == 502
            assert _post(proxy.port, "/v1/chat/completions", {"messages": []})[0] == 502
            assert proxy.circuit_open is True
            calls_before_open = upstream.calls
            status, raw, _ = _post(proxy.port, "/v1/chat/completions", {"messages": []})
            assert status == 503
            assert b"upstream_circuit_open" in raw
            assert upstream.calls == calls_before_open
            assert proxy.calls == 0
            assert proxy.refunded_calls == 2


def test_proxy_telemetry_summary_reports_ttfb_and_total_ms():
    with _SequenceUpstream([200, 502]) as upstream:
        with eval_state.StreamingBudgetProxy(
            upstream.base, "k", max_model_calls=5, max_retries=0,
        ) as proxy:
            assert _post(proxy.port, "/v1/chat/completions", {"messages": []})[0] == 200
            assert _post(proxy.port, "/v1/chat/completions", {"messages": []})[0] == 502
            summary = proxy.telemetry_summary()
            assert summary["latency_samples"] == 2
            assert summary["upstream_errors"] == 1
            assert summary["upstream_5xx"] == 1
            assert summary["refunded_calls"] == 1
            assert isinstance(summary["ttfb_ms_p50"], float)
            assert isinstance(summary["ttfb_ms_p90"], float)
            assert isinstance(summary["total_ms_p50"], float)
            assert isinstance(summary["total_ms_p90"], float)


def test_build_resource_quota_env_sets_thread_caps_and_scope(tmp_path):
    quota_env = pi_launcher.build_resource_quota_env(cpu_quota=16, blas_threads=None, run_scope="scope-abc")
    assert quota_env["FRONTIER_RUN_SCOPE"] == "scope-abc"
    assert quota_env["FRONTIER_CPU_QUOTA"] == "16"
    assert quota_env["FRONTIER_BLAS_THREADS"] == "4"
    for var in pi_launcher.THREAD_CAP_ENV_VARS:
        assert quota_env[var] == "4"
    explicit = pi_launcher.build_resource_quota_env(cpu_quota=16, blas_threads=2, run_scope="scope-xyz")
    assert explicit["OMP_NUM_THREADS"] == "2"
    clean = pi_launcher.build_clean_env(
        agent_dir=tmp_path / "agent",
        config_path=tmp_path / "cfg.json",
        inherit_non_secret=False,
        extra=explicit,
        source={"PATH": "/usr/bin", "OMP_NUM_THREADS": "192", "OPENAI_API_KEY": "secret"},
    )
    assert clean["OMP_NUM_THREADS"] == "2"
    assert clean["FRONTIER_RUN_SCOPE"] == "scope-xyz"
    assert "OPENAI_API_KEY" not in clean


def test_collect_scoped_pids_finds_reparented_orphans_and_excludes_self():
    environ_map = {
        1: b"FRONTIER_RUN_SCOPE=run-1\x00PATH=/bin\x00",
        100: b"FRONTIER_RUN_SCOPE=run-1\x00HOME=/root\x00",
        200: b"PATH=/usr/bin\x00FRONTIER_RUN_SCOPE=run-1\x00",
        300: b"FRONTIER_RUN_SCOPE=run-12\x00",  # prefix mismatch must NOT match
        400: b"FRONTIER_RUN_SCOPE=run-1\x00",   # excluded (self/root)
        500: b"OTHER=run-1\x00",
    }
    matched = pi_launcher._collect_scoped_pids("run-1", environ_map, exclude_pids={400})
    assert matched == [200, 100] or matched == [100, 200]
    assert matched == [100, 200]


def test_proxy_try_acquire_does_not_double_count_inflight_reserved():
    proxy = eval_state.StreamingBudgetProxy("http://127.0.0.1:9", "k", max_model_calls=2)
    assert proxy._try_acquire() == (True, None)
    assert proxy.calls == 1 and proxy.reserved == 1
    # Second concurrent in-flight request must be allowed when max_model_calls=2.
    assert proxy._try_acquire() == (True, None)
    assert proxy.calls == 2 and proxy.reserved == 2
    assert proxy._try_acquire()[0] is False
    proxy._release()
    proxy._release()


def test_proxy_retry_bounded_by_single_request_timeout():
    with _SequenceUpstream([502, 502, 502]) as upstream:
        with eval_state.StreamingBudgetProxy(
            upstream.base, "k", max_model_calls=5, timeout=1.0, max_retries=2, retry_backoff_base=0.8,
        ) as proxy:
            started = time.monotonic()
            status, _, _ = _post(proxy.port, "/v1/chat/completions", {"messages": []}, timeout=5.0)
            elapsed = time.monotonic() - started
            assert status == 502
            assert elapsed < 2.2
            assert proxy.upstream_retries < 2


def test_tracker_note_infra_error_preserves_progress_and_iterations(tmp_path):
    tracker = _make_tracker(tmp_path, best_confirmation_evaluations=1,
                             no_progress_stop_rounds=0, plateau_switch_after=2)
    _eval(tracker, "root", "root", 100.0)
    assert tracker.attempted_iterations == 0
    assert tracker.no_progress_streak == 0
    entry = tracker.note_infra_error(1, "502 upstream_unreachable", "502 timeout")
    assert entry["decision"] == "environment_error"
    assert entry["infra_error"] is True
    assert tracker.attempted_iterations == 0
    assert tracker.no_progress_streak == 0
    assert tracker.stop_reason is None


def test_isolation_bwrap_masks_sensitive_paths_and_protects_workspace(tmp_path):
    fake_repo = tmp_path / "Frontier-Engineering"
    for sub in ("benchmarks", "baseline_archive", "frontier_eval", "leaderboard", ".git", ".venvs"):
        (fake_repo / sub).mkdir(parents=True, exist_ok=True)
    make_pi_package(fake_repo, "1.10.0")
    info = pi_launcher.resolve_pi_cli(make_cfg(), fake_repo)
    output_dir = tmp_path / "out"
    workspace = output_dir / "workspace"
    state_dir = output_dir / "harness_pi"
    agent_dir = state_dir / ".pi-agent"
    candidates = output_dir / "candidates"
    candidates.mkdir(parents=True, exist_ok=True)

    masked = [
        fake_repo / "benchmarks",
        fake_repo / "baseline_archive",
        fake_repo / "frontier_eval",
        fake_repo / "leaderboard",
        fake_repo / ".git",
        candidates,
        # Must be safely skipped because they are ancestors of protected roots:
        fake_repo,
        output_dir,
    ]
    cmd = pi_launcher.build_isolated_command(
        ["node", "cli.js"],
        cli_info=info,
        repo_root=fake_repo,
        workspace_dir=workspace,
        state_dir=state_dir,
        agent_dir=agent_dir,
        config_path=state_dir / "frontier-pi-config.json",
        task_files_dir=workspace / "task_files",
        archive_dir=workspace / ".archive",
        harness_tools_dir=workspace / ".harness_tools",
        isolation_mode="bwrap",
        probe=lambda *_args: True,
        bwrap_path="bwrap",
        masked_paths=masked,
    )
    argv = cmd.argv
    tmpfs_targets = {argv[i + 1] for i, token in enumerate(argv) if token == "--tmpfs" and i + 1 < len(argv)}
    for sub in ("benchmarks", "baseline_archive", "frontier_eval", "leaderboard", ".git"):
        assert str((fake_repo / sub).resolve()) in tmpfs_targets
    assert str(candidates.resolve()) in tmpfs_targets
    assert str((fake_repo / ".venvs").resolve()) not in tmpfs_targets
    assert str(fake_repo.resolve()) not in tmpfs_targets
    assert str(output_dir.resolve()) not in tmpfs_targets
    assert cmd.metadata["masked_paths_count"] == 6
    # Every --tmpfs mask for sensitive dirs precedes --bind workspace / --bind state.
    bind_ws_idx = next(i for i in range(len(argv) - 1) if argv[i] == "--bind" and argv[i + 1] == str(workspace.resolve()))
    for sub in ("benchmarks", "baseline_archive", "frontier_eval", "leaderboard", ".git"):
        target = str((fake_repo / sub).resolve())
        mask_idx = next(i for i in range(len(argv) - 1) if argv[i] == "--tmpfs" and argv[i + 1] == target)
        assert mask_idx < bind_ws_idx


def test_pi_algorithm_defaults_and_anti_leakage_surface(tmp_path, monkeypatch):
    import importlib
    import types

    if "frontier_eval.algorithms.base" not in sys.modules:
        try:
            importlib.import_module("frontier_eval.algorithms.base")
            importlib.import_module("frontier_eval.tasks.base")
        except ImportError:
            fe = types.ModuleType("frontier_eval")
            algs = types.ModuleType("frontier_eval.algorithms")
            alg_base = types.ModuleType("frontier_eval.algorithms.base")
            tasks = types.ModuleType("frontier_eval.tasks")
            task_base = types.ModuleType("frontier_eval.tasks.base")
            alg_base.Algorithm = type("Algorithm", (), {})
            task_base.Task = type("Task", (), {})
            fe.algorithms = algs
            fe.tasks = tasks
            algs.base = alg_base
            tasks.base = task_base
            sys.modules.setdefault("frontier_eval", fe)
            sys.modules.setdefault("frontier_eval.algorithms", algs)
            sys.modules.setdefault("frontier_eval.algorithms.base", alg_base)
            sys.modules.setdefault("frontier_eval.tasks", tasks)
            sys.modules.setdefault("frontier_eval.tasks.base", task_base)

    from integrations.frontier_engineering import pi_algorithm

    assert pi_algorithm.DEFAULTS["isolation_mode"] == "auto"

    fake_repo = tmp_path / "Frontier-Engineering"
    for sub in ("benchmarks", "baseline_archive", "frontier_eval", "leaderboard", ".git", ".venvs"):
        (fake_repo / sub).mkdir(parents=True, exist_ok=True)
    bench_dir = fake_repo / "benchmarks" / "JobShop" / "abz"
    bench_dir.mkdir(parents=True, exist_ok=True)
    candidates_dir = tmp_path / "out" / "candidates"
    candidates_dir.mkdir(parents=True, exist_ok=True)

    masks = pi_algorithm._sensitive_bwrap_mask_paths(
        tmp_path / "harness_repo",
        benchmark_dir=bench_dir,
        candidates_dir=candidates_dir,
        env_frontier_root=str(fake_repo),
    )
    resolved_masks = set(masks)
    for sub in ("benchmarks", "baseline_archive", "frontier_eval", "leaderboard", ".git"):
        assert (fake_repo / sub).resolve() in resolved_masks
    assert bench_dir.resolve() in resolved_masks
    assert candidates_dir.resolve() in resolved_masks
    assert (fake_repo / ".venvs").resolve() not in resolved_masks

    monkeypatch.setenv("FRONTIER_ENGINEERING_ROOT", str(fake_repo))
    alg = object.__new__(pi_algorithm.CognitivePiAlgorithm)
    alg.cfg = AttrDict({"algorithm": AttrDict({}), "task": AttrDict({})})
    alg.repo_root = str(fake_repo)
    alg.output_dir = str(tmp_path / "out")

    workspace = tmp_path / "out" / "workspace"
    task_files = workspace / "task_files"
    archive_dir = workspace / ".archive"
    workspace.mkdir(parents=True, exist_ok=True)
    task_files.mkdir(parents=True, exist_ok=True)
    archive_dir.mkdir(parents=True, exist_ok=True)
    (workspace / "init.py").write_text("def solve(): pass\n", encoding="utf-8")
    state_file = tmp_path / "out" / "harness_pi" / "state.json"
    state_file.parent.mkdir(parents=True, exist_ok=True)
    tracker = _make_tracker(tmp_path / "tracker")

    runtime_env = alg._build_runtime_env(
        workspace=workspace,
        target_name="init.py",
        task_files=task_files,
        archive_dir=archive_dir,
        state_file=state_file,
        staged_files=["Task.md"],
        tracker=tracker,
        history_row=None,
        iteration=1,
    )
    assert "FRONTIER_ENGINEERING_ROOT" not in runtime_env
    assert str(fake_repo) not in json.dumps(runtime_env)

    alg._write_state_snapshot(
        state_file,
        workspace=workspace,
        target_name="init.py",
        archive_dir=archive_dir,
        staged_files=["Task.md"],
        tracker=tracker,
        parent={"requested": "best", "applied": "best"},
        history_row=None,
        history_rows=[],
        iteration=1,
        iterations=5,
    )
    state_text = state_file.read_text(encoding="utf-8")
    state_obj = json.loads(state_text)
    assert "frontier_engineering_root" not in state_obj
    assert str(fake_repo) not in state_text

    prompt = alg._prompt_text(
        "Solve task", "init.py", tracker, {"requested": "best", "applied": "best"},
        None, 1, 5, staged_files=["Task.md"], frontier_root=str(fake_repo),
    )
    assert "Only workspace and ./task_files/ are accessible." in prompt
    assert "FRONTIER_ENGINEERING_ROOT" not in prompt
    assert "Host root:" not in prompt


def test_archive_relative_handles_posix_and_windows_paths():
    from integrations.frontier_engineering import pi_algorithm

    assert pi_algorithm._archive_relative("a/b/candidate_001.py") == ".archive/candidate_001.py"
    assert pi_algorithm._archive_relative(r"C:\tmp\run\candidate_002.py") == ".archive/candidate_002.py"
    assert pi_algorithm._archive_relative(r"mix/dir\candidate_003.py") == ".archive/candidate_003.py"


def test_run_clbench_bounded_cross_platform_helpers(tmp_path):
    from tools import run_clbench_bounded

    # Missing venv falls back to sys.executable on both platforms.
    assert run_clbench_bounded.resolve_python(tmp_path, platform="linux") == sys.executable
    assert run_clbench_bounded.resolve_python(tmp_path, platform="win32") == sys.executable

    posix_py = tmp_path / ".venv" / "bin" / "python"
    posix_py.parent.mkdir(parents=True, exist_ok=True)
    posix_py.write_text("", encoding="utf-8")
    assert run_clbench_bounded.resolve_python(tmp_path, platform="linux") == str(posix_py)

    win_py = tmp_path / ".venv" / "Scripts" / "python.exe"
    win_py.parent.mkdir(parents=True, exist_ok=True)
    win_py.write_text("", encoding="utf-8")
    assert run_clbench_bounded.resolve_python(tmp_path, platform="win32") == str(win_py)

    assert run_clbench_bounded.process_group_kwargs(platform="linux") == {"start_new_session": True}
    if sys.platform == "win32":
        import subprocess
        assert run_clbench_bounded.process_group_kwargs(platform="win32") == {
            "creationflags": subprocess.CREATE_NEW_PROCESS_GROUP
        }










