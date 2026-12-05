<#
.SYNOPSIS
  Thunder JA Search installer for Windows (Thunderbird 140+).
.DESCRIPTION
  Downloads the latest release XPI from GitHub Releases, verifies SHA-256 when
  available, removes any legacy thunder-ja-search@local.xpi, and installs the
  add-on into the default Thunderbird profile's extensions directory.
#>
[CmdletBinding()]
param(
  [string]$Version = 'latest'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$Repo = 'kemusigakowai/thunder-ja-search'
$AddonId = '{a6b8efce-5bed-4092-a668-78ed729f00ce}'
$LegacyAddonId = 'thunder-ja-search@local'

# Ensure Thunderbird is not running
if (Get-Process -Name 'thunderbird' -ErrorAction SilentlyContinue) {
  Write-Host ''
  Write-Host 'Thunderbird が起動中です。先に Thunderbird を完全に終了してから再実行してください。' -ForegroundColor Yellow
  exit 1
}

# Locate Thunderbird profiles directory
$TbRoot = Join-Path $env:APPDATA 'Thunderbird'
$ProfilesIni = Join-Path $TbRoot 'profiles.ini'
if (-not (Test-Path $ProfilesIni)) {
  throw "Thunderbird のプロファイル設定が見つかりません: $ProfilesIni`nThunderbird を一度起動してから再実行してください。"
}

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

  if ($installDefault) {
    $matched = $profiles | Where-Object { $_.Path -eq $installDefault } | Select-Object -First 1
    if ($matched) {
      return $(if ($matched.IsRelative) { Join-Path $RootDir $matched.Path } else { $matched.Path })
    }
    $candidate = Join-Path $RootDir $installDefault
    if (Test-Path $candidate) { return $candidate }
  }

  $chosen = ($profiles | Where-Object { $_.Default } | Select-Object -First 1)
  if (-not $chosen) { $chosen = $profiles | Select-Object -First 1 }
  if (-not $chosen -or -not $chosen.Path) {
    throw 'Thunderbird のプロファイルパスを特定できませんでした。'
  }
  return $(if ($chosen.IsRelative) { Join-Path $RootDir $chosen.Path } else { $chosen.Path })
}

$ProfileDir = Get-DefaultProfilePath -RootDir $TbRoot -IniPath $ProfilesIni
if (-not (Test-Path $ProfileDir)) {
  throw "プロファイルフォルダが存在しません: $ProfileDir"
}

# Fetch release metadata from GitHub
$ApiUrl = if ($Version -eq 'latest') {
  "https://api.github.com/repos/$Repo/releases/latest"
} else {
  $tag = if ($Version.StartsWith('v')) { $Version } else { "v$Version" }
  "https://api.github.com/repos/$Repo/releases/tags/$tag"
}

Write-Host "最新リリース情報を取得しています ($ApiUrl)..."
$Headers = @{ 'User-Agent' = 'thunder-ja-search-installer' }
$Release = Invoke-RestMethod -Uri $ApiUrl -Headers $Headers

$XpiAsset = $Release.assets | Where-Object { $_.name -like 'thunder-ja-search-*.xpi' } | Select-Object -First 1
if (-not $XpiAsset) {
  throw "リリース $($Release.tag_name) に .xpi ファイルが見つかりません。"
}
$ShaAsset = $Release.assets | Where-Object { $_.name -eq "$($XpiAsset.name).sha256" } | Select-Object -First 1

$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("thunder-ja-search-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $TempDir | Out-Null

try {
  $XpiFile = Join-Path $TempDir $XpiAsset.name
  Write-Host "ダウンロード中: $($XpiAsset.name) ..."
  Invoke-WebRequest -Uri $XpiAsset.browser_download_url -OutFile $XpiFile -Headers $Headers

  if ($ShaAsset) {
    $ShaFile = Join-Path $TempDir $ShaAsset.name
    Invoke-WebRequest -Uri $ShaAsset.browser_download_url -OutFile $ShaFile -Headers $Headers
    $ExpectedHash = ((Get-Content -Path $ShaFile -Raw).Trim() -split '\s+')[0].ToLowerInvariant()
    $ActualHash = (Get-FileHash -Path $XpiFile -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($ExpectedHash -ne $ActualHash) {
      throw "SHA-256 チェックサムが一致しません。expected=$ExpectedHash actual=$ActualHash"
    }
    Write-Host "SHA-256 検証 OK ($ActualHash)" -ForegroundColor Green
  }

  $ExtDir = Join-Path $ProfileDir 'extensions'
  New-Item -ItemType Directory -Path $ExtDir -Force | Out-Null

  # Remove legacy 0.17.8-and-earlier ID if present
  $LegacyFile = Join-Path $ExtDir "$LegacyAddonId.xpi"
  if (Test-Path $LegacyFile) {
    Remove-Item -Path $LegacyFile -Force
    Write-Host "旧版 ($LegacyAddonId) を削除しました。"
  }

  $DestFile = Join-Path $ExtDir "$AddonId.xpi"
  Copy-Item -Path $XpiFile -Destination $DestFile -Force

  Write-Host ''
  Write-Host "インストールが完了しました: $($Release.tag_name)" -ForegroundColor Green
  Write-Host "配置先: $DestFile"
  Write-Host ''
  Write-Host '次に Thunderbird を起動してください。'
  Write-Host '初回起動時にアドオンの有効化確認が表示された場合は「有効にする」を押してください。'
} finally {
  Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}
