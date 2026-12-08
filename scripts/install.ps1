<#
.SYNOPSIS
  Thunder JA Search installer for Windows (Thunderbird 140+).
.DESCRIPTION
  Downloads the latest release XPI from GitHub Releases, verifies its SHA-256
  checksum, installs the add-on into the default Thunderbird profile's
  extensions directory, and removes any legacy thunder-ja-search@local.xpi.
  Compatible with Windows PowerShell 5.1 and PowerShell 7+ (ASCII-only for irm | iex safety).
#>
param(
  [string]$Version = 'latest'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Ensure TLS 1.2+ on Windows PowerShell 5.1
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
  # Ignore if already managed by OS / .NET 6+
}

$Repo = 'kemusigakowai/thunder-ja-search'
$AddonId = '{a6b8efce-5bed-4092-a668-78ed729f00ce}'
$LegacyAddonId = 'thunder-ja-search@local'

# Ensure Thunderbird is not running
if (Get-Process -Name 'thunderbird' -ErrorAction SilentlyContinue) {
  Write-Host ''
  Write-Host 'ERROR: Thunderbird is currently running.' -ForegroundColor Yellow
  Write-Host 'Please close Thunderbird completely, then run this command again.' -ForegroundColor Yellow
  return
}

# Locate Thunderbird root directory (standard installer + Microsoft Store MSIX fallback)
function Find-ThunderbirdRoot {
  $candidates = @()
  if ($env:APPDATA) {
    $candidates += (Join-Path $env:APPDATA 'Thunderbird')
  }
  if ($env:LOCALAPPDATA) {
    $pkgRoot = Join-Path $env:LOCALAPPDATA 'Packages'
    if (Test-Path $pkgRoot) {
      Get-ChildItem -Path $pkgRoot -Directory -Filter '*Thunderbird*' -ErrorAction SilentlyContinue | ForEach-Object {
        $candidates += (Join-Path $_.FullName 'LocalCache\Roaming\Thunderbird')
      }
    }
  }
  foreach ($dir in $candidates) {
    if (Test-Path (Join-Path $dir 'profiles.ini')) {
      return $dir
    }
  }
  return $null
}

$TbRoot = Find-ThunderbirdRoot
if (-not $TbRoot) {
  throw 'Thunderbird profiles.ini was not found. Please launch Thunderbird at least once, close it, and try again.'
}
$ProfilesIni = Join-Path $TbRoot 'profiles.ini'

# Parse profiles.ini to find the default profile path
function Get-DefaultProfilePath {
  param([string]$RootDir, [string]$IniPath)

  $lines = Get-Content -Path $IniPath -Encoding UTF8
  $section = ''
  $installDefault = $null
  $profiles = @()
  $current = $null

  foreach ($raw in $lines) {
    $line = $raw.Trim()
    if (-not $line -or $line.StartsWith('#') -or $line.StartsWith(';')) { continue }
    if ($line -match '^\[(.+)\]$') {
      if ($current) { $profiles += [pscustomobject]$current; $current = $null }
      $section = $Matches[1]
      if ($section -like 'Profile*') {
        $current = @{ Name = ''; Path = ''; IsRelative = $true; Default = $false }
      }
      continue
    }
    if ($line -match '^([^=]+)=(.*)$') {
      $key = $Matches[1].Trim()
      $val = $Matches[2].Trim()
      if ($section -like 'Install*' -and $key -eq 'Default' -and -not $installDefault) {
        $installDefault = $val
      } elseif ($current) {
        switch ($key) {
          'Name'       { $current.Name = $val }
          'Path'       { $current.Path = $val }
          'IsRelative' { $current.IsRelative = ($val -eq '1') }
          'Default'    { $current.Default = ($val -eq '1') }
        }
      }
    }
  }
  if ($current) { $profiles += [pscustomobject]$current }

  function Resolve-RelPath([string]$p, [bool]$isRel) {
    $norm = $p -replace '/', '\'
    if ($isRel) { return (Join-Path $RootDir $norm) }
    return $norm
  }

  if ($installDefault) {
    $matched = $profiles | Where-Object { $_.Path -eq $installDefault } | Select-Object -First 1
    if ($matched) {
      return (Resolve-RelPath $matched.Path $matched.IsRelative)
    }
    $candidate = Resolve-RelPath $installDefault $true
    if (Test-Path $candidate) { return $candidate }
  }

  $chosen = ($profiles | Where-Object { $_.Default } | Select-Object -First 1)
  if (-not $chosen) { $chosen = $profiles | Select-Object -First 1 }
  if (-not $chosen -or -not $chosen.Path) {
    throw "Could not determine default Thunderbird profile from: $IniPath"
  }
  return (Resolve-RelPath $chosen.Path $chosen.IsRelative)
}

$ProfileDir = Get-DefaultProfilePath -RootDir $TbRoot -IniPath $ProfilesIni
if (-not (Test-Path $ProfileDir)) {
  throw "Thunderbird profile directory does not exist: $ProfileDir"
}

# Fetch release metadata from GitHub
$ApiUrl = if ($Version -eq 'latest') {
  "https://api.github.com/repos/$Repo/releases/latest"
} else {
  $tag = if ($Version.StartsWith('v')) { $Version } else { "v$Version" }
  "https://api.github.com/repos/$Repo/releases/tags/$tag"
}

Write-Host "Fetching release metadata from $ApiUrl ..."
$Headers = @{ 'User-Agent' = 'thunder-ja-search-installer' }
$Release = Invoke-RestMethod -Uri $ApiUrl -Headers $Headers -UseBasicParsing

$XpiAsset = $Release.assets | Where-Object { $_.name -like 'thunder-ja-search-*.xpi' } | Select-Object -First 1
if (-not $XpiAsset) {
  throw "No .xpi asset found in release $($Release.tag_name)."
}
$ShaAsset = $Release.assets | Where-Object { $_.name -eq "$($XpiAsset.name).sha256" } | Select-Object -First 1
if (-not $ShaAsset) {
  throw "No .sha256 checksum asset found in release $($Release.tag_name)."
}

$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("thunder-ja-search-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $TempDir | Out-Null
$StagedFile = $null

try {
  $XpiFile = Join-Path $TempDir $XpiAsset.name
  Write-Host "Downloading $($XpiAsset.name) ..."
  Invoke-WebRequest -Uri $XpiAsset.browser_download_url -OutFile $XpiFile -Headers $Headers -UseBasicParsing

  $ShaFile = Join-Path $TempDir $ShaAsset.name
  Invoke-WebRequest -Uri $ShaAsset.browser_download_url -OutFile $ShaFile -Headers $Headers -UseBasicParsing
  $ShaText = (Get-Content -Path $ShaFile -Raw).Trim()
  $ExpectedHash = if ($ShaText) { ($ShaText -split '\s+')[0].ToLowerInvariant() } else { '' }
  if ($ExpectedHash -notmatch '^[0-9a-f]{64}$') {
    throw "Invalid SHA-256 checksum format in $($ShaAsset.name)."
  }
  $ActualHash = (Get-FileHash -Path $XpiFile -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($ExpectedHash -ne $ActualHash) {
    throw "SHA-256 mismatch: expected=$ExpectedHash actual=$ActualHash"
  }
  Write-Host "SHA-256 verified: $ActualHash" -ForegroundColor Green

  $ExtDir = Join-Path $ProfileDir 'extensions'
  New-Item -ItemType Directory -Path $ExtDir -Force | Out-Null

  $DestFile = Join-Path $ExtDir "$AddonId.xpi"
  $StagedFile = Join-Path $ExtDir (".$AddonId.xpi." + [System.Guid]::NewGuid().ToString('N') + '.tmp')
  Copy-Item -Path $XpiFile -Destination $StagedFile -Force
  Move-Item -Path $StagedFile -Destination $DestFile -Force
  $StagedFile = $null

  # Remove legacy 0.17.8-and-earlier ID after the new add-on is in place
  $LegacyFile = Join-Path $ExtDir "$LegacyAddonId.xpi"
  if (Test-Path $LegacyFile) {
    Remove-Item -Path $LegacyFile -Force
    Write-Host "Removed legacy add-on: $LegacyAddonId"
  }

  Write-Host ''
  Write-Host "Installed Thunder JA Search $($Release.tag_name)" -ForegroundColor Green
  Write-Host "Location: $DestFile"
  Write-Host ''
  Write-Host 'Next steps:'
  Write-Host '  1. Start Thunderbird.'
  Write-Host '  2. If prompted to enable the new add-on, click Enable.'
} finally {
  if ($StagedFile -and (Test-Path $StagedFile)) {
    Remove-Item -Path $StagedFile -Force -ErrorAction SilentlyContinue
  }
  Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}
