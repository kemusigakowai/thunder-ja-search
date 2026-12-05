#!/usr/bin/env bash
set -euo pipefail

# Thunder JA Search installer for macOS and Linux (Thunderbird 140+).
# Downloads the latest release XPI from GitHub Releases, verifies SHA-256 when
# available, removes any legacy thunder-ja-search@local.xpi, and installs the
# add-on into the default Thunderbird profile's extensions directory.

REPO="kemusigakowai/thunder-ja-search"
ADDON_ID="{a6b8efce-5bed-4092-a668-78ed729f00ce}"
LEGACY_ADDON_ID="thunder-ja-search@local"
VERSION="${1:-latest}"

# Check if Thunderbird is running
if pgrep -x thunderbird >/dev/null 2>&1 || pgrep -f "/Thunderbird.app/Contents/MacOS/thunderbird" >/dev/null 2>&1; then
  echo "Thunderbird が起動中です。先に Thunderbird を完全に終了してから再実行してください。" >&2
  exit 1
fi

# Locate Thunderbird root directory
TB_ROOT=""
OS="$(uname -s)"
if [ "$OS" = "Darwin" ]; then
  TB_ROOT="$HOME/Library/Thunderbird"
else
  for candidate in \
    "$HOME/.thunderbird" \
    "$HOME/snap/thunderbird/common/.thunderbird" \
    "$HOME/.var/app/org.mozilla.Thunderbird/.thunderbird"; do
    if [ -f "$candidate/profiles.ini" ]; then
      TB_ROOT="$candidate"
      break
    fi
  done
fi

PROFILES_INI="$TB_ROOT/profiles.ini"
if [ -z "$TB_ROOT" ] || [ ! -f "$PROFILES_INI" ]; then
  echo "Thunderbird のプロファイル設定 (profiles.ini) が見つかりません。" >&2
  echo "Thunderbird を一度起動してから再実行してください。" >&2
  exit 1
fi

# Parse profiles.ini using python3 (available on macOS and Linux) or awk fallback
resolve_profile() {
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$TB_ROOT" "$PROFILES_INI" <<'PY'
import configparser, os, sys

root, ini_path = sys.argv[1], sys.argv[2]
cp = configparser.RawConfigParser()
cp.read(ini_path, encoding="utf-8")

install_default = None
for sec in cp.sections():
    if sec.startswith("Install") and cp.has_option(sec, "Default"):
        install_default = cp.get(sec, "Default").strip()
        break

profiles = []
for sec in cp.sections():
    if sec.startswith("Profile") and cp.has_option(sec, "Path"):
        path = cp.get(sec, "Path").strip()
        is_rel = cp.get(sec, "IsRelative", fallback="1").strip() == "1"
        is_def = cp.get(sec, "Default", fallback="0").strip() == "1"
        full = os.path.join(root, path) if is_rel else path
        profiles.append((path, full, is_def))

if install_default:
    for rel, full, _ in profiles:
        if rel == install_default:
            print(full)
            sys.exit(0)
    candidate = os.path.join(root, install_default)
    if os.path.isdir(candidate):
        print(candidate)
        sys.exit(0)

for _, full, is_def in profiles:
    if is_def:
        print(full)
        sys.exit(0)

if profiles:
    print(profiles[0][1])
    sys.exit(0)

sys.exit(1)
PY
  else
    awk -v root="$TB_ROOT" '
      /^\[Install/ { in_install=1; next }
      /^\[/ { in_install=0 }
      in_install && /^Default=/ { sub(/^Default=/, ""); print root "/" $0; found=1; exit }
      END { if (!found) exit 1 }
    ' "$PROFILES_INI"
  fi
}

PROFILE_DIR="$(resolve_profile)"
if [ -z "$PROFILE_DIR" ] || [ ! -d "$PROFILE_DIR" ]; then
  echo "プロファイルフォルダを特定できませんでした: $PROFILE_DIR" >&2
  exit 1
fi

if [ "$VERSION" = "latest" ]; then
  API_URL="https://api.github.com/repos/$REPO/releases/latest"
else
  case "$VERSION" in
    v*) TAG="$VERSION" ;;
    *)  TAG="v$VERSION" ;;
  esac
  API_URL="https://api.github.com/repos/$REPO/releases/tags/$TAG"
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "最新リリース情報を取得しています ($API_URL)..."
RELEASE_JSON="$TMP_DIR/release.json"
curl -fsSL -H "User-Agent: thunder-ja-search-installer" "$API_URL" -o "$RELEASE_JSON"

if command -v python3 >/dev/null 2>&1; then
  read -r TAG_NAME XPI_NAME XPI_URL SHA_NAME SHA_URL < <(
    python3 - "$RELEASE_JSON" <<'PY'
import json, sys

data = json.load(open(sys.argv[1], encoding="utf-8"))
tag = data.get("tag_name", "")
xpi = next((a for a in data.get("assets", []) if a["name"].startswith("thunder-ja-search-") and a["name"].endswith(".xpi")), None)
if not xpi:
    sys.exit(1)
sha = next((a for a in data.get("assets", []) if a["name"] == xpi["name"] + ".sha256"), None)
print(tag, xpi["name"], xpi["browser_download_url"], sha["name"] if sha else "-", sha["browser_download_url"] if sha else "-")
PY
  )
else
  echo "python3 が見つからないためリリース情報を解析できませんでした。" >&2
  exit 1
fi

XPI_FILE="$TMP_DIR/$XPI_NAME"
echo "ダウンロード中: $XPI_NAME ..."
curl -fsSL -H "User-Agent: thunder-ja-search-installer" "$XPI_URL" -o "$XPI_FILE"

if [ "$SHA_URL" != "-" ]; then
  SHA_FILE="$TMP_DIR/$SHA_NAME"
  curl -fsSL -H "User-Agent: thunder-ja-search-installer" "$SHA_URL" -o "$SHA_FILE"
  EXPECTED_HASH="$(awk '{print tolower($1)}' "$SHA_FILE")"
  if command -v shasum >/dev/null 2>&1; then
    ACTUAL_HASH="$(shasum -a 256 "$XPI_FILE" | awk '{print tolower($1)}')"
  else
    ACTUAL_HASH="$(sha256sum "$XPI_FILE" | awk '{print tolower($1)}')"
  fi
  if [ "$EXPECTED_HASH" != "$ACTUAL_HASH" ]; then
    echo "SHA-256 チェックサムが一致しません: expected=$EXPECTED_HASH actual=$ACTUAL_HASH" >&2
    exit 1
  fi
  echo "SHA-256 検証 OK ($ACTUAL_HASH)"
fi

EXT_DIR="$PROFILE_DIR/extensions"
mkdir -p "$EXT_DIR"

LEGACY_FILE="$EXT_DIR/$LEGACY_ADDON_ID.xpi"
if [ -f "$LEGACY_FILE" ]; then
  rm -f "$LEGACY_FILE"
  echo "旧版 ($LEGACY_ADDON_ID) を削除しました。"
fi

DEST_FILE="$EXT_DIR/$ADDON_ID.xpi"
cp "$XPI_FILE" "$DEST_FILE"

echo ""
echo "インストールが完了しました: $TAG_NAME"
echo "配置先: $DEST_FILE"
echo ""
echo "次に Thunderbird を起動してください。"
echo "初回起動時にアドオンの有効化確認が表示された場合は「有効にする」を押してください。"
