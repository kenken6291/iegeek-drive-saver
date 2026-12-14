#!/usr/bin/env python3
"""
ieGeek RTSP 常時録画 → Googleドライブ自動保存（recorder.py）

・ffmpeg でRTSP映像を segment_minutes ごとのMP4に区切って録画
・区切りが終わったファイルから順に、GAS経由でGoogleドライブへ直接アップロード
・送信に成功したらPC側のファイルは削除（設定で残すことも可能）
・カメラが切れたら自動で再接続／映像が止まったら自動で再起動
・送れずにたまった録画が max_local_gb を超えたら、古いものから消してディスクを守る

起動:  python recorder.py      （止めるときは Ctrl+C）
設定:  同じフォルダの config.json
必要:  Python 3.8+ と ffmpeg（追加のpipパッケージは不要）
"""
import json
import logging
import logging.handlers
import re
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

BASE = Path(__file__).resolve().parent
CFG_PATH = BASE / "config.json"
if not CFG_PATH.exists():
    print("config.json がありません。config.example.json をコピーして作ってください。")
    sys.exit(1)
CFG = json.loads(CFG_PATH.read_text(encoding="utf-8"))

CAM = re.sub(r'[\\/:*?"<>|\s]', "_", CFG.get("camera_name", "cam")) or "cam"
RTSP_URL = CFG["rtsp_url"]
GAS_URL = CFG["gas_url"]
PIN = str(CFG["pin"])
SEG_SEC = int(CFG.get("segment_minutes", 10)) * 60
SUBFOLDER = CFG.get("drive_subfolder", "常時録画")
KEEP_LOCAL = bool(CFG.get("keep_local_after_upload", False))
MAX_LOCAL_BYTES = float(CFG.get("max_local_gb", 20)) * 1024 ** 3
FFMPEG = CFG.get("ffmpeg", "ffmpeg")
AUDIO = bool(CFG.get("record_audio", True))

REC_DIR = BASE / CFG.get("rec_dir", "rec")
DONE_DIR = REC_DIR / "uploaded"
LOG_DIR = BASE / "logs"
for d in (REC_DIR, DONE_DIR, LOG_DIR):
    d.mkdir(parents=True, exist_ok=True)

CHUNK = 8 * 1024 * 1024   # 8MB（256KBの倍数）
STALL_SEC = 90            # これ以上ファイルが増えなければ映像停止とみなす
MIN_BYTES = 100 * 1024    # これ未満は壊れた断片として扱う
NAME_RE = re.compile(r"_(\d{8})_(\d{6})\.mp4$")

# ---------- ログ ----------
log = logging.getLogger("rec")
log.setLevel(logging.INFO)
_fmt = logging.Formatter("%(asctime)s [%(levelname)s] %(message)s", "%Y-%m-%d %H:%M:%S")
_fh = logging.handlers.RotatingFileHandler(LOG_DIR / "recorder.log", maxBytes=2_000_000,
                                           backupCount=5, encoding="utf-8")
_fh.setFormatter(_fmt)
_sh = logging.StreamHandler(sys.stdout)
_sh.setFormatter(_fmt)
log.addHandler(_fh)
log.addHandler(_sh)

stop = threading.Event()


def mask(url):
    return re.sub(r"(rtsp://[^:/@]*:)[^@]*@", r"\1****@", url)


# =========================================================
# 録画
# =========================================================
def ffmpeg_cmd():
    out = str(REC_DIR / f"{CAM}_%Y%m%d_%H%M%S.mp4")
    cmd = [FFMPEG, "-hide_banner", "-loglevel", "warning", "-y",
           "-rtsp_transport", "tcp", "-timeout", "15000000",
           "-i", RTSP_URL, "-map", "0:v:0"]
    if AUDIO:
        # ieGeekの音声は G.711(pcm_alaw) が多くMP4に入らないため AAC に変換
        cmd += ["-map", "0:a:0?", "-c:a", "aac", "-b:a", "32k"]
    cmd += ["-c:v", "copy",
            "-f", "segment", "-segment_time", str(SEG_SEC), "-segment_atclocktime", "1",
            "-reset_timestamps", "1", "-strftime", "1",
            "-segment_format", "mp4", "-segment_format_options", "movflags=+faststart",
            out]
    return cmd


def newest_rec():
    files = sorted(REC_DIR.glob(f"{CAM}_*.mp4"))
    return files[-1] if files else None


def stop_ffmpeg(p):
    if p.poll() is not None:
        return
    try:
        p.stdin.write(b"q")  # きれいに終了させて最後のMP4を壊さない
        p.stdin.flush()
        p.wait(timeout=15)
    except Exception:
        pass
    if p.poll() is None:
        p.kill()
        p.wait()


def record_loop():
    backoff = 5
    while not stop.is_set():
        log.info("録画開始: %s", mask(RTSP_URL))
        started = time.time()
        try:
            p = subprocess.Popen(ffmpeg_cmd(), stdin=subprocess.PIPE)
        except FileNotFoundError:
            log.error("ffmpeg が見つかりません（config.json の ffmpeg を確認）")
            stop.set()
            return
        last_key, last_change = None, time.time()
        while p.poll() is None and not stop.is_set():
            stop.wait(5)
            f = newest_rec()
            key = (f.name, f.stat().st_size) if f and f.exists() else None
            if key != last_key:
                last_key, last_change = key, time.time()
            elif time.time() - last_change > STALL_SEC:
                log.warning("映像が %d 秒止まっています。録画を再起動します", STALL_SEC)
                break
        stop_ffmpeg(p)
        if stop.is_set():
            break
        ran = time.time() - started
        backoff = 5 if ran > 120 else min(backoff * 2, 300)
        log.warning("録画が終了しました（%d秒稼働）。%d秒後に再接続します", ran, backoff)
        stop.wait(backoff)
    log.info("録画を停止しました")


# =========================================================
# アップロード（GASでセッション発行 → Driveへ直接PUT）
# =========================================================
def gas(action, **kw):
    body = json.dumps({"action": action, "pin": PIN, **kw}).encode("utf-8")
    req = urllib.request.Request(GAS_URL, data=body,
                                 headers={"Content-Type": "text/plain;charset=utf-8"})
    with urllib.request.urlopen(req, timeout=90) as r:
        d = json.loads(r.read().decode("utf-8"))
    if not d.get("ok"):
        raise RuntimeError(d.get("error") or "GASエラー")
    return d


def put(url, data, headers):
    """戻り値: ('done', json) / ('partial', 次のoffset or None)"""
    req = urllib.request.Request(url, data=data, method="PUT", headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=300) as r:
            return "done", json.loads(r.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as e:
        if e.code == 308:
            rng = e.headers.get("Range")
            return "partial", (int(rng.split("-")[1]) + 1) if rng else 0
        raise


def query_offset(url, size):
    st, val = put(url, b"", {"Content-Range": f"bytes */{size}", "Content-Length": "0"})
    return size if st == "done" else val


def shot_time_ms(path):
    m = NAME_RE.search(path.name)
    if not m:
        return int(path.stat().st_mtime * 1000)
    dt = datetime.strptime(m.group(1) + m.group(2), "%Y%m%d%H%M%S")
    return int(dt.timestamp() * 1000)


def upload(path):
    size = path.stat().st_size
    s = gas("init", fileName=path.name, size=size, mimeType="video/mp4",
            lastModified=shot_time_ms(path), keepName=True, subfolder=SUBFOLDER,
            note=f"RTSP自動録画 {CAM}")
    url, off, retry = s["uploadUrl"], 0, 0
    with open(path, "rb") as f:
        while off < size:
            f.seek(off)
            data = f.read(CHUNK)
            end = off + len(data) - 1
            try:
                st, val = put(url, data, {"Content-Range": f"bytes {off}-{end}/{size}",
                                          "Content-Length": str(len(data))})
                if st == "done":
                    return s
                off = val if val else end + 1
                retry = 0
            except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as e:
                code = getattr(e, "code", None)
                if code and code < 500 and code not in (408, 429):
                    raise
                retry += 1
                if retry > 6 or stop.is_set():
                    raise
                log.warning("  送信エラー（%s）%d回目の再試行…", e, retry)
                time.sleep(min(5 * retry, 60))
                try:
                    q = query_offset(url, size)
                    if q >= size:
                        return s
                    off = q
                except Exception:
                    pass  # 状態が取れなければ同じ位置から再送
    return s


def finished_files():
    files = sorted(REC_DIR.glob(f"{CAM}_*.mp4"))
    if not files:
        return []
    newest = files[-1]
    # 最新ファイルは録画中。ただし長く更新されていなければ（録画停止中）完成扱い
    if time.time() - newest.stat().st_mtime < 60:
        files = files[:-1]
    return files


def protect_disk():
    files = sorted(REC_DIR.glob(f"{CAM}_*.mp4")) + sorted(DONE_DIR.glob("*.mp4"))
    total = sum(f.stat().st_size for f in files)
    done_first = sorted(DONE_DIR.glob("*.mp4")) + sorted(REC_DIR.glob(f"{CAM}_*.mp4"))[:-1]
    for f in done_first:
        if total <= MAX_LOCAL_BYTES:
            break
        sz = f.stat().st_size
        log.warning("PCの保存容量が上限を超えたため削除: %s", f.name)
        f.unlink(missing_ok=True)
        total -= sz


def upload_loop():
    while not stop.is_set():
        for f in finished_files():
            if stop.is_set():
                break
            try:
                if f.stat().st_size < MIN_BYTES:
                    log.info("小さすぎるため破棄: %s", f.name)
                    f.unlink(missing_ok=True)
                    continue
                mb = f.stat().st_size / 1048576
                t0 = time.time()
                log.info("送信開始: %s (%.1fMB)", f.name, mb)
                r = upload(f)
                log.info("送信完了: %s → ドライブ/%s（%.0f秒）", f.name, r.get("folder", ""),
                         time.time() - t0)
                if KEEP_LOCAL:
                    f.replace(DONE_DIR / f.name)
                else:
                    f.unlink(missing_ok=True)
            except Exception as e:
                log.error("送信失敗: %s … %s（あとで再送します）", f.name, e)
                break  # ネットが落ちている可能性。少し待ってから全体をやり直す
        protect_disk()
        stop.wait(30)
    log.info("アップロード処理を停止しました")


# =========================================================
def main():
    log.info("=== ieGeek RTSP 常時録画 起動（カメラ: %s / %d分ごと） ===", CAM, SEG_SEC // 60)
    try:
        gas("auth")
        log.info("GAS接続OK")
    except Exception as e:
        log.error("GASに接続できません: %s（URLとPINを確認）", e)
        sys.exit(1)

    def on_signal(*_):
        log.info("停止要求を受け付けました…")
        stop.set()
    signal.signal(signal.SIGINT, on_signal)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, on_signal)

    t_rec = threading.Thread(target=record_loop, daemon=True)
    t_up = threading.Thread(target=upload_loop, daemon=True)
    t_rec.start()
    t_up.start()
    while not stop.is_set():
        time.sleep(1)
    t_rec.join(timeout=30)
    t_up.join(timeout=10)
    log.info("=== 終了 ===")


if __name__ == "__main__":
    main()
