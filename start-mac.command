#!/bin/bash
# ダブルクリックで GA Click Audit を起動する（Mac）。手順は docs/setup-mac.md
cd "$(dirname "$0")" || exit 1

# ダブルクリックで開いたターミナルでは、Homebrew や nvm で入れた Node.js が見つからないことがあるので補う
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
if ! command -v node >/dev/null 2>&1 && [ -s "$HOME/.nvm/nvm.sh" ]; then
  . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1
fi

if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "Node.js が見つかりません。"
  echo "開いたページから LTS 版をダウンロードしてインストールし、もう一度この起動ファイルを開いてください。"
  open "https://nodejs.org/ja/download"
  echo ""
  read -r -p "Enter キーを押すと閉じます" _
  exit 1
fi

node scripts/launch.mjs
code=$?
if [ "$code" -ne 0 ]; then
  echo ""
  read -r -p "Enter キーを押すと閉じます" _
fi
exit "$code"
