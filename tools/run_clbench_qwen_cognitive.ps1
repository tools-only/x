param(
    [string]$ClbenchRoot = 'D:\clbench-qwen-cognitive-https',
    [string]$DotEnvPath = 'D:\autoresearch_pi_project\.env',
    [string]$Task = 'blind_spectrum_monitoring',
    [string]$Schedule = 'default',
    [string]$Model = 'gpt-5.6-sol',
    [string]$Thinking = 'medium',
    [int]$SystemTimeout = 600,
    [int]$MaxWallSeconds = 0,
    [int]$Runs = 0,
    [int]$MaxWorkers = 0,
    [switch]$NoLiveServer,
    [switch]$Smoke,
    [switch]$DryRun
)

$benchmarkRoot = (Resolve-Path -LiteralPath $ClbenchRoot -ErrorAction Stop).Path
$dotenv = (Resolve-Path -LiteralPath $DotEnvPath -ErrorAction Stop).Path
if (-not (Test-Path -LiteralPath (Join-Path $benchmarkRoot '.venv\Scripts\python.exe'))) {
    throw "CL-Bench virtual environment is missing. Run 'uv sync' in $benchmarkRoot first."
}
if (-not (Test-Path -LiteralPath (Join-Path $benchmarkRoot 'src\systems\qwen_cognitive\system.py'))) {
    throw "qwen_cognitive is not installed in $benchmarkRoot. Run tools/install_clbench_cognitive.py first."
}

foreach ($rawLine in Get-Content -LiteralPath $dotenv) {
    $line = $rawLine.Trim()
    if (-not $line -or $line.StartsWith('#') -or -not $line.Contains('=')) { continue }
    $parts = $line.Split('=', 2)
    $key = $parts[0].Trim()
    $value = $parts[1].Trim()
    if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) {
        $value = $value.Substring(1, $value.Length - 2)
    }
    [Environment]::SetEnvironmentVariable($key, $value, 'Process')
}

$hasBase = -not [string]::IsNullOrEmpty($env:OPENAI_API_BASE) -or -not [string]::IsNullOrEmpty($env:ARC_OPENAI_API_BASE)
$hasKey = -not [string]::IsNullOrEmpty($env:OPENAI_API_KEY) -or -not [string]::IsNullOrEmpty($env:ARC_OPENAI_API_KEY)
if (-not $hasBase -or -not $hasKey) {
    throw 'The dotenv file must define an OpenAI-compatible API base and API key (OPENAI_* or ARC_OPENAI_*). Values are not displayed.'
}
if ($MaxWallSeconds -lt 0) { throw 'MaxWallSeconds must be nonnegative (0 means no deadline).' }
if ($SystemTimeout -lt 1) { throw 'SystemTimeout must be positive.' }
if ($Runs -lt 0 -or $MaxWorkers -lt 0) { throw 'Runs and MaxWorkers must be nonnegative.' }

$clbenchArgs = @( $(if ($Smoke) { 'smoke' } else { 'run' }), $Task, '--system', 'qwen_cognitive')
if ($Schedule) { $clbenchArgs += @('--schedule', $Schedule) }
if ($Task -eq 'blind_spectrum_monitoring' -and $Schedule -eq 'default') {
    $clbenchArgs += @('--task.corpus-id', 'mixed_grid_lifecycle', '--task.repeat-instructions', 'false')
}
if ($Model) { $clbenchArgs += @('--system.model', $Model) }
if ($Thinking) { $clbenchArgs += @('--system.thinking', $Thinking) }
$clbenchArgs += @('--system.timeout', [string]$SystemTimeout)
if (-not $Smoke) {
    if ($Runs) { $clbenchArgs += @('--runs', [string]$Runs) }
    if ($MaxWorkers) { $clbenchArgs += @('--max-workers', [string]$MaxWorkers) }
    if ($NoLiveServer) { $clbenchArgs += '--no-live-server' }
}
if ($DryRun) { $clbenchArgs += '--dry-run' }

Push-Location $benchmarkRoot
try {
    if ($DryRun) {
        & uv run --no-sync clbench @clbenchArgs
    }
    else {
        $runId = 'cognitive-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
        $clbenchArgs += @('--run-group-id', $runId)
        & python (Join-Path $PSScriptRoot 'run_clbench_bounded.py') --clbench-root $benchmarkRoot --seconds $MaxWallSeconds --run-id $runId @clbenchArgs
    }
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
finally {
    Pop-Location
}
