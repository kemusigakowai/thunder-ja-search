#!/usr/bin/env bash
set -euo pipefail

# Thunder JA Search installer for macOS and Linux (Thunderbird 140+).
# Uses only standard POSIX/macOS tools (curl, awk, shasum/sha256sum) so it works
# on vanilla macOS without Xcode Command Line Tools or python3.

REPO="kemusigakowai/thunder-ja-search"
ADDON_ID="{a6b8efce-5bed-4092-a668-78ed729f00ce}"
LEGACY_ADDON_ID="thunder-ja-search@local"
VERSION="${1:-latest}"

# Check if Thunderbird is running
if pgrep -x thunderbird >/dev/null 2>&1 || pgrep -f "/Thunderbird\.app/Contents/MacOS/thunderbird" >/dev/null 2>&1; then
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

# Parse profiles.ini using pure awk (no python3 required on vanilla macOS)
resolve_profile() {
  awk -v root="$TB_ROOT" '
    function trim(s) {
      sub(/^[ \t\r\n]+/, "", s)
      sub(/[ \t\r\n]+$/, "", s)
      return s
    }
    function flush_profile() {
      if (in_prof && cur_path != "") {
        n++
        p_path[n] = cur_path
        p_rel[n] = cur_rel
        p_def[n] = cur_def
      }
      in_prof = 0; cur_path = ""; cur_rel = 1; cur_def = 0
    }
    {
      line = trim($0)
      if (line == "" || line ~ /^[#;]/) next
      if (line ~ /^\[.*\]$/) {
        flush_profile()
        sec = substr(line, 2, length(line) - 2)
        in_install = (sec ~ /^Install/)
        if (sec ~ /^Profile/) in_prof = 1
        next
      }
      eq = index(line, "=")
      if (eq == 0) next
      key = trim(substr(line, 1, eq - 1))
      val = trim(substr(line, eq + 1))
      if (in_install && key == "Default" && install_def == "") {
        install_def = val
      } else if (in_prof) {
        if (key == "Path") cur_path = val
        else if (key == "IsRelative") cur_rel = (val == "1" ? 1 : 0)
        else if (key == "Default") cur_def = (val == "1" ? 1 : 0)
      }
    }
    END {
      flush_profile()
      if (install_def != "") {
        for (i = 1; i <= n; i++) {
          if (p_path[i] == install_def) {
            print (p_rel[i] ? root "/" p_path[i] : p_path[i])
            exit 0
          }
        }
        print root "/" install_def
        exit 0
      }
      for (i = 1; i <= n; i++) {
        if (p_def[i]) {
          print (p_rel[i] ? root "/" p_path[i] : p_path[i])
          exit 0
        }
      }
      if (n > 0) {
        print (p_rel[1] ? root "/" p_path[1] : p_path[1])
        exit 0
      }
      exit 1
    }
  ' "$PROFILES_INI"
}

PROFILE_DIR="$(resolve_profile)"
if [ -z "$PROFILE_DIR" ] || [ ! -d "$PROFILE_DIR" ]; then
  echo "プロファイルフォルダを特定できませんでした: $PROFILE_DIR" >&2
  exit 1
fi

# Resolve latest tag via HTTP redirect (avoids GitHub API rate limits and JSON parsing)
if [ "$VERSION" = "latest" ]; then
  echo "最新リリースを確認しています..."
  FINAL_URL="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest")"
  TAG_NAME="${FINAL_URL##*/}"
  if [ -z "$TAG_NAME" ] || [ "$TAG_NAME" = "releases" ] || [ "$TAG_NAME" = "latest" ]; then
    echo "最新リリースのタグを取得できませんでした: $FINAL_URL" >&2
    exit 1
  fi
else
  case "$VERSION" in
    v*) TAG_NAME="$VERSION" ;;
    *)  TAG_NAME="v$VERSION" ;;
  esac
fi

VER="${TAG_NAME#v}"
XPI_NAME="thunder-ja-search-${VER}.xpi"
XPI_URL="https://github.com/$REPO/releases/download/$TAG_NAME/$XPI_NAME"
SHA_URL="${XPI_URL}.sha256"

TMP_DIR="$(mktemp -d)"
STAGED_FILE=""
cleanup() {
  rm -rf "$TMP_DIR"
  if [ -n "$STAGED_FILE" ] && [ -f "$STAGED_FILE" ]; then
    rm -f "$STAGED_FILE"
  fi
}
trap cleanup EXIT

XPI_FILE="$TMP_DIR/$XPI_NAME"
echo "ダウンロード中: $XPI_NAME ($TAG_NAME) ..."
curl -fsSL "$XPI_URL" -o "$XPI_FILE"

SHA_FILE="$TMP_DIR/${XPI_NAME}.sha256"
if ! curl -fsSL "$SHA_URL" -o "$SHA_FILE"; then
  echo "SHA-256 チェックサムファイルを取得できませんでした: $SHA_URL" >&2
  exit 1
fi

EXPECTED_HASH="$(awk 'NR == 1 {print tolower($1)}' "$SHA_FILE")"
if ! printf '%s\n' "$EXPECTED_HASH" | grep -Eq '^[0-9a-f]{64}$'; then
  echo "SHA-256 チェックサムの形式が不正です: $EXPECTED_HASH" >&2
  exit 1
fi

if command -v shasum >/dev/null 2>&1; then
  ACTUAL_HASH="$(shasum -a 256 "$XPI_FILE" | awk '{print tolower($1)}')"
elif command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_HASH="$(sha256sum "$XPI_FILE" | awk '{print tolower($1)}')"
else
  echo "SHA-256 検証ツール (shasum または sha256sum) が見つかりません。" >&2
  exit 1
fi

if [ "$EXPECTED_HASH" != "$ACTUAL_HASH" ]; then
  echo "SHA-256 チェックサムが一致しません: expected=$EXPECTED_HASH actual=$ACTUAL_HASH" >&2
  exit 1
fi
echo "SHA-256 検証 OK ($ACTUAL_HASH)"

EXT_DIR="$PROFILE_DIR/extensions"
mkdir -p "$EXT_DIR"

DEST_FILE="$EXT_DIR/$ADDON_ID.xpi"
STAGED_FILE="$(mktemp "$EXT_DIR/.${ADDON_ID}.xpi.XXXXXX")"
cp "$XPI_FILE" "$STAGED_FILE"
mv -f "$STAGED_FILE" "$DEST_FILE"
STAGED_FILE=""

LEGACY_FILE="$EXT_DIR/$LEGACY_ADDON_ID.xpi"
if [ -f "$LEGACY_FILE" ]; then
  rm -f "$LEGACY_FILE"
  echo "旧版 ($LEGACY_ADDON_ID) を削除しました。"
fi

echo ""
echo "インストールが完了しました: $TAG_NAME"
echo "配置先: $DEST_FILE"
echo ""
echo "次に Thunderbird を起動してください。"
echo "初回起動時にアドオンの有効化確認が表示された場合は「有効にする」を押してください。"
