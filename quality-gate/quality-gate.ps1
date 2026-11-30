$ErrorActionPreference = "Stop"

function ConvertTo-WindowsArgument([string]$Argument) {
  if ($Argument -ne "" -and $Argument -notmatch '[\s"]') {
    return $Argument
  }

  # Escape backslashes before a literal quote or the closing delimiter.
  $escaped = $Argument -replace '(\\*)"', '$1$1\"' -replace '(\\+)\z', '$1$1'
  return '"' + $escaped + '"'
}

$node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) {
  $locale = @($env:LC_ALL, $env:LC_MESSAGES, $env:LANG) | Where-Object { $_ } | Select-Object -First 1
  $language = if ($locale -match '^pt([-_.]|$)') { "pt-BR" } else { "en" }
  $catalog = Get-Content -LiteralPath (Join-Path $PSScriptRoot "bin/scope/messages.$language.json") -Raw -Encoding UTF8 |
    ConvertFrom-Json
  [Console]::Error.WriteLine($catalog.NODE_REQUIRED)
  exit 3
}

$entryPoint = Join-Path $PSScriptRoot "bin/quality-gate.js"
$nodeArguments = @(
  ConvertTo-WindowsArgument $entryPoint
  foreach ($argument in $args) {
    # PowerShell parses bare comma-separated values as arrays when invoking a script.
    ConvertTo-WindowsArgument ($argument -join ",")
  }
)

$startInfo = New-Object System.Diagnostics.ProcessStartInfo
$startInfo.FileName = $node.Path
$startInfo.Arguments = $nodeArguments -join " "
$startInfo.WorkingDirectory = (Get-Location -PSProvider FileSystem).ProviderPath
$startInfo.UseShellExecute = $false

$child = [System.Diagnostics.Process]::Start($startInfo)
try {
  $child.WaitForExit()
  exit $child.ExitCode
} finally {
  $child.Dispose()
}
