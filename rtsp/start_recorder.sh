#!/bin/sh
# Mac / Linux / Raspberry Pi 用。終了しても30秒後に自動再起動します。
cd "$(dirname "$0")"
while true; do
  python3 recorder.py
  echo "録画プログラムが終了しました。30秒後に再起動します（Ctrl+C で終了）"
  sleep 30
done
