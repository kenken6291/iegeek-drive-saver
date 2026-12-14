#!/usr/bin/env python3
"""
SDカードの中身をGoogleドライブ（とPC）へコピー（sdcopy.py）

カメラから抜いたSDカードをPCに挿して実行します。
・動画/写真を全部探してドライブの「SDカード/日付/」へ送信
・一度コピーしたファイルは記録しておき、次回からは飛ばす（何度実行してもOK）
・.264 / .265 などの生データは、ffmpegでMP4に変換してから送る（再生しやすくするため）
・--pc を付けるとPCにも日付フォルダでコピー

使い方:
  python sdcopy.py E:\\                 SDカードのドライブを指定してコピー
  python sdcopy.py E:\\ --list          中身を確認するだけ（何もコピーしない）
  python sdcopy.py E:\\ --pc C:\\camrec\\sd     PCにもコピー
  python sdcopy.py E:\\ --pc C:\\camrec\\sd --no-drive   PCだけにコピー
  python sdcopy.py                     SDカードらしいドライブを自動で探す

設定は config.json の gas_url / pin を使います（sd_subfolder でフォルダ名変更可）。
"""
import argparse
import json
import os
import re
import shutil
import string
import subprocess
import sys
import tempfile
import time
from datetime import datetime
from pathlib import Path

from driveup import DriveUploader

BASE = Path(__file__).resolve().parent
LEDGER = BASE / "sd_copied.json"

VIDEO = {".mp4": "video/mp4", ".mov": "video/quicktime", ".avi": "video/x-msvideo",
         ".mkv": "video/x-matroska", ".ts": "video/mp2t",
         ".264": "video/h264", ".h264": "video/h264",
         ".265": "video/h265", ".h265": "video/h265", ".hevc": "video/h265"}
IMAGE = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png"}
RAW = {".264", ".h264", ".265", ".h265", ".hevc"}
SKIP_DIRS = {"system volume information", "$recycle.bin", ".trashes", ".spotlight-v100",
             ".fseventsd", "lost.dir"}
MIN_BYTES = 10 * 1024

DATE_RE = re.compile(r"(20\d{2})[-_/\\]?(0[1-9]|1[0-2])[-_/\\]?(0[1-9]|[12]\d|3[01])")
TIME_RE = re.compile(r"([01]\d|2[0-3])[-_:/\\]?([0-5]\d)[-_:/\\]?([0-5]\d)?")


# ---------------------------------------------------------
def load_cfg():
    p = BASE / "config.json"
    if not p.exists():
        print("config.json がありません（config.example.json をコピーして gas_url と pin を設定）")
        sys.exit(1)
    return json.loads(p.read_text(encoding="utf-8"))


def load_ledger():
    if LEDGER.exists():
        try:
            return json.loads(LEDGER.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            pass
    return {}


def save_ledger(d):
    tmp = LEDGER.with_suffix(".tmp")
    tmp.write_text(json.dumps(d, ensure_ascii=False, indent=1), encoding="utf-8")
    tmp.replace(LEDGER)


def fmt_size(b):
    return f"{b / 1073741824:.2f}GB" if b >= 1073741824 else f"{b / 1048576:.1f}MB"


# ---------------------------------------------------------
def scan(root):
    out = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames
                       if d.lower() not in SKIP_DIRS and not d.startswith(".")]
        for fn in filenames:
            if fn.startswith("."):
                continue
            ext = os.path.splitext(fn)[1].lower()
            if ext not in VIDEO and ext not in IMAGE:
                continue
            p = Path(dirpath) / fn
            try:
                st = p.stat()
            except OSError:
                continue
            if st.st_size < MIN_BYTES:
                continue
            out.append(p)
    out.sort()
    return out


def find_sd_candidates():
    cands = []
    if os.name == "nt":
        sysdrive = os.environ.get("SystemDrive", "C:").upper()[0]
        roots = [f"{c}:\\" for c in string.ascii_uppercase if c not in ("A", "B", sysdrive)]
    elif sys.platform == "darwin":
        roots = [str(p) for p in Path("/Volumes").glob("*") if p.name != "Macintosh HD"]
    else:
        user = os.environ.get("USER", "")
        roots = [str(p) for base in (f"/media/{user}", "/media", "/mnt") for p in Path(base).glob("*")]
    for r in roots:
        if not os.path.isdir(r):
            continue
        # 浅く見て動画があればSDカード候補
        hit = 0
        for dirpath, dirnames, filenames in os.walk(r):
            if dirpath.count(os.sep) - r.count(os.sep) > 3:
                dirnames[:] = []
                continue
            hit += sum(1 for f in filenames if os.path.splitext(f)[1].lower() in VIDEO)
            if hit:
                break
        if hit:
            cands.append(r)
    return cands


def shot_time(rel, path):
    """パスやファイル名から撮影日時を推定。なければファイルの更新日時"""
    s = rel.replace("\\", "/")
    mt = datetime.fromtimestamp(path.stat().st_mtime)
    m = None
    for m in DATE_RE.finditer(s):
        pass  # 一番最後（ファイル名に近い方）の日付を採用
    if not m:
        return mt
    y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
    t = TIME_RE.search(s, m.end())
    if t:
        hh, mm, ss = int(t.group(1)), int(t.group(2)), int(t.group(3) or 0)
    elif mt.date() == datetime(y, mo, d).date():
        hh, mm, ss = mt.hour, mt.minute, mt.second
    else:
        hh = mm = ss = 0
    try:
        return datetime(y, mo, d, hh, mm, ss)
    except ValueError:
        return mt


def drive_name(dt, rel, ext_override=None):
    flat = re.sub(r"[\\/]+", "-", rel).strip("-")
    flat = re.sub(r'[:*?"<>|#%&{}$!\'@+`=\s]', "_", flat)
    if ext_override:
        flat = os.path.splitext(flat)[0] + ext_override
    return f"{dt:%Y%m%d_%H%M%S}_{flat}"[-120:]


def convert_raw(ffmpeg, src, tmpdir):
    dst = Path(tmpdir) / (src.stem + ".mp4")
    cmd = [ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-fflags", "+genpts",
           "-i", str(src), "-c", "copy", "-movflags", "+faststart", str(dst)]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return None
    if r.returncode == 0 and dst.exists() and dst.stat().st_size > MIN_BYTES:
        return dst
    return None


# ---------------------------------------------------------
def main():
    ap = argparse.ArgumentParser(description="SDカードの録画をGoogleドライブ/PCへコピー")
    ap.add_argument("sd", nargs="?", help="SDカードの場所（例 E:\\ や /Volumes/NO NAME）")
    ap.add_argument("--list", action="store_true", help="中身を表示するだけ")
    ap.add_argument("--pc", help="PCにもコピーする先のフォルダ")
    ap.add_argument("--no-drive", action="store_true", help="ドライブには送らない")
    ap.add_argument("--no-convert", action="store_true", help=".264等をMP4に変換しない")
    ap.add_argument("--all", action="store_true", help="コピー済みの記録を無視して全部コピー")
    a = ap.parse_args()

    sd = a.sd
    if not sd:
        c = find_sd_candidates()
        if len(c) == 1:
            sd = c[0]
            print(f"SDカードを見つけました: {sd}")
        else:
            print("SDカードの場所を指定してください。例: python sdcopy.py E:\\")
            if c:
                print("候補: " + " / ".join(c))
            sys.exit(1)
    root = Path(sd)
    if not root.is_dir():
        print(f"{sd} が見つかりません")
        sys.exit(1)

    print(f"■ {root} を調べています…")
    files = scan(root)
    if not files:
        print("動画・写真が見つかりませんでした。")
        sys.exit(0)

    exts = {}
    for p in files:
        e = p.suffix.lower()
        exts[e] = exts.get(e, 0) + 1
    total = sum(p.stat().st_size for p in files)
    print(f"  {len(files)}件 / {fmt_size(total)}  内訳: " +
          ", ".join(f"{k} {v}件" for k, v in sorted(exts.items())))

    if a.list:
        days = {}
        for p in files:
            rel = str(p.relative_to(root))
            dt = shot_time(rel, p)
            days.setdefault(dt.strftime("%Y-%m-%d"), []).append(rel)
        for d in sorted(days):
            print(f"  {d}: {len(days[d])}件  例) {days[d][0]}")
        return

    cfg = load_cfg()
    ffmpeg = cfg.get("ffmpeg", "ffmpeg")
    sub = cfg.get("sd_subfolder", "SDカード")
    up = None
    if not a.no_drive:
        up = DriveUploader(cfg["gas_url"], cfg["pin"])
        try:
            up.gas("auth")
        except Exception as e:
            print(f"✖ GASに接続できません: {e}")
            sys.exit(1)
    if a.no_drive and not a.pc:
        print("--no-drive のときは --pc でコピー先を指定してください")
        sys.exit(1)
    pc_root = Path(a.pc) if a.pc else None

    ledger = load_ledger()
    todo = []
    for p in files:
        rel = str(p.relative_to(root))
        st = p.stat()
        key = f"{rel}|{st.st_size}|{int(st.st_mtime)}"
        rec = ledger.get(key, {})
        need_drive = up is not None and (a.all or not rec.get("drive"))
        need_pc = pc_root is not None and (a.all or not rec.get("pc"))
        if need_drive or need_pc:
            todo.append((p, rel, key, need_drive, need_pc))

    print(f"■ コピーするもの: {len(todo)}件（コピー済み {len(files) - len(todo)}件は飛ばします）")
    ok = ng = 0
    t_all = time.time()
    with tempfile.TemporaryDirectory() as tmpdir:
        for i, (p, rel, key, need_drive, need_pc) in enumerate(todo, 1):
            ext = p.suffix.lower()
            dt = shot_time(rel, p)
            src, mime, ext_over = p, VIDEO.get(ext) or IMAGE.get(ext), None
            head = f"[{i}/{len(todo)}] {rel} ({fmt_size(p.stat().st_size)})"
            if ext in RAW and not a.no_convert:
                conv = convert_raw(ffmpeg, p, tmpdir)
                if conv:
                    src, mime, ext_over = conv, "video/mp4", ".mp4"
                    head += " →MP4変換"
                else:
                    head += " （変換できず元のまま）"
            name = drive_name(dt, rel, ext_over)
            rec = ledger.get(key, {})
            try:
                if need_pc:
                    dst_dir = pc_root / dt.strftime("%Y-%m-%d")
                    dst_dir.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(src, dst_dir / name)
                    rec["pc"] = str(dst_dir / name)
                if need_drive:
                    def prog(done, size, _h=head):
                        print(f"\r{_h} … {done * 100 // size}%", end="", flush=True)
                    r = up.upload(src, name, dt.timestamp() * 1000, subfolder=sub,
                                  mime=mime, note=f"SDカード {rel}", on_progress=prog)
                    rec["drive"] = f"{r.get('folder', '')}/{name}"
                rec["at"] = datetime.now().isoformat(timespec="seconds")
                ledger[key] = rec
                save_ledger(ledger)
                print(f"\r{head} … ✔ 完了" + " " * 10)
                ok += 1
            except KeyboardInterrupt:
                print("\n中断しました（ここまでの分は記録済み。次回は続きから）")
                break
            except Exception as e:
                print(f"\r{head} … ✖ {e}")
                ng += 1
            finally:
                if src is not p:
                    try:
                        src.unlink()
                    except OSError:
                        pass

    mins = (time.time() - t_all) / 60
    print(f"\n■ 完了 {ok}件 / 失敗 {ng}件（{mins:.1f}分）")
    if ng:
        print("  失敗分は、もう一度同じコマンドを実行すると再挑戦します。")


if __name__ == "__main__":
    main()
