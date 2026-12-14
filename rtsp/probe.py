#!/usr/bin/env python3
"""
ieGeekカメラのRTSP URL探し（probe.py）

使い方:
  python probe.py 192.168.1.50
  python probe.py 192.168.1.50 --user admin --password 自分のパスワード

ポートが開いているかを調べ、よくあるURLを順に試して
映像が取れたURLを表示します。見つかったURLを config.json の rtsp_url に貼ってください。
"""
import argparse
import json
import shutil
import socket
import subprocess
import sys
from urllib.parse import quote

RTSP_PORTS = [554, 8554, 10554]
HINT_PORTS = [80, 8000, 8080, 5000]  # Web画面やONVIF用（参考表示）
PATHS = [
    "/11", "/12",                              # ieGeek系（HiSilicon系）でもっとも多い
    "/live/ch00_0", "/live/ch00_1",
    "/onvif1", "/onvif2",
    "/ch0_0.h264", "/ch0_1.h264",
    "/stream1", "/stream2", "/stream0",
    "/h264", "/live", "/av0_0", "/0", "/1", "/",
]
DEFAULT_CREDS = [("admin", ""), ("admin", "admin"), ("admin", "123456"), ("admin", "888888"), ("", "")]


def port_open(ip, port, timeout=1.5):
    try:
        with socket.create_connection((ip, port), timeout=timeout):
            return True
    except OSError:
        return False


def try_url(ffprobe, url):
    cmd = [ffprobe, "-v", "error", "-rtsp_transport", "tcp", "-timeout", "5000000",
           "-show_entries", "stream=codec_type,codec_name,width,height",
           "-of", "json", url]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=12)
    except subprocess.TimeoutExpired:
        return None, "タイムアウト"
    if r.returncode == 0:
        try:
            return json.loads(r.stdout).get("streams", []), ""
        except json.JSONDecodeError:
            return [], ""
    err = (r.stderr or "").strip().splitlines()
    return None, err[-1] if err else "失敗"


def build_url(ip, port, path, user, pw):
    auth = ""
    if user:
        auth = quote(user, safe="") + ":" + quote(pw, safe="") + "@"
    return f"rtsp://{auth}{ip}:{port}{path}"


def main():
    ap = argparse.ArgumentParser(description="ieGeekカメラのRTSP URLを探します")
    ap.add_argument("ip", help="カメラのIPアドレス（例 192.168.1.50）")
    ap.add_argument("--user", default=None, help="ユーザー名（通常 admin）")
    ap.add_argument("--password", default=None, help="カメラのパスワード")
    ap.add_argument("--ffprobe", default="ffprobe", help="ffprobeの場所")
    a = ap.parse_args()

    ffprobe = shutil.which(a.ffprobe) or a.ffprobe
    if not shutil.which(ffprobe):
        print("✖ ffprobe が見つかりません。ffmpeg をインストールしてください（READMEを参照）")
        sys.exit(1)

    print(f"■ {a.ip} のポートを確認中…")
    open_rtsp = [p for p in RTSP_PORTS if port_open(a.ip, p)]
    for p in HINT_PORTS:
        if port_open(a.ip, p):
            print(f"  ・ポート {p} が開いています（Web画面/ONVIFの可能性）")
    if not open_rtsp:
        print("✖ RTSPポート（554/8554/10554）が開いていません。")
        print("  → このカメラはRTSP非対応か、アプリの設定でRTSP/ONVIFがOFFの可能性があります。")
        print("  → バッテリー式のカメラは多くの場合RTSP非対応です。")
        sys.exit(2)
    print(f"  ・RTSPポート: {open_rtsp}")

    creds = [(a.user, a.password or "")] if a.user is not None else DEFAULT_CREDS
    found = []
    for port in open_rtsp:
        for user, pw in creds:
            auth_fail = 0
            for path in PATHS:
                url = build_url(a.ip, port, path, user, pw)
                shown = build_url(a.ip, port, path, user, "****" if pw else "")
                streams, err = try_url(ffprobe, url)
                if streams is not None:
                    v = next((s for s in streams if s.get("codec_type") == "video"), {})
                    au = next((s for s in streams if s.get("codec_type") == "audio"), {})
                    info = f"{v.get('codec_name','?')} {v.get('width','?')}x{v.get('height','?')}"
                    if au:
                        info += f" / 音声 {au.get('codec_name')}"
                    print(f"  ✔ 成功: {shown}  ({info})")
                    found.append((url, info))
                else:
                    print(f"  - {shown} … {err[:60]}")
                    if "401" in err or "Unauthorized" in err:
                        auth_fail += 1
                        if auth_fail >= 2:
                            print("    （認証エラーが続くので、このID/パスワードの組み合わせは飛ばします）")
                            break
            if found:
                break
        if found:
            break

    print()
    if found:
        print("■ 見つかりました。config.json の rtsp_url に次を貼ってください：")
        for url, info in found:
            print(f"  {url}    ← {info}")
        print("  ※ /11 は高画質、/12 は低画質（容量を節約したいときは /12）")
    else:
        print("✖ 映像が取れるURLは見つかりませんでした。")
        print("  ・認証エラーが出た場合 → --user admin --password ＜カメラのパスワード＞ を付けて再実行")
        print("  ・ieGeek Cam アプリの設定に「RTSP」「ONVIF」「NVR接続」等の項目があればONにする")


if __name__ == "__main__":
    main()
