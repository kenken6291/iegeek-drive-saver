"""
driveup.py — GAS経由でGoogleドライブへ大きなファイルを送る共通部品
（recorder.py と sdcopy.py から使います）

GASで「再開可能アップロード」のURLを発行してもらい、
ファイル本体は8MBずつDriveへ直接送ります。途中で切れても続きから再送します。
"""
import json
import time
import urllib.error
import urllib.request

CHUNK = 8 * 1024 * 1024  # 8MB（256KBの倍数）


class DriveUploader:
    def __init__(self, gas_url, pin, log=None, should_stop=None):
        self.gas_url = gas_url
        self.pin = str(pin)
        self.log = log
        self.should_stop = should_stop or (lambda: False)

    # ---------- GAS ----------
    def gas(self, action, **kw):
        body = json.dumps({"action": action, "pin": self.pin, **kw}).encode("utf-8")
        req = urllib.request.Request(self.gas_url, data=body,
                                     headers={"Content-Type": "text/plain;charset=utf-8"})
        with urllib.request.urlopen(req, timeout=90) as r:
            d = json.loads(r.read().decode("utf-8"))
        if not d.get("ok"):
            raise RuntimeError(d.get("error") or "GASエラー")
        return d

    # ---------- Drive ----------
    @staticmethod
    def _put(url, data, headers):
        """('done', json) か ('partial', 次のoffset or None) を返す"""
        req = urllib.request.Request(url, data=data, method="PUT", headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=300) as r:
                return "done", json.loads(r.read().decode("utf-8") or "{}")
        except urllib.error.HTTPError as e:
            if e.code == 308:
                rng = e.headers.get("Range")
                return "partial", (int(rng.split("-")[1]) + 1) if rng else None
            raise

    def _query_offset(self, url, size):
        st, val = self._put(url, b"", {"Content-Range": f"bytes */{size}", "Content-Length": "0"})
        return size if st == "done" else (val or 0)

    def upload(self, path, name, shot_ms, subfolder="", mime="video/mp4", note="",
               on_progress=None):
        """path のファイルを name でドライブへ。戻り値はGASのinit応答（folder等）"""
        size = path.stat().st_size
        s = self.gas("init", fileName=name, size=size, mimeType=mime,
                     lastModified=int(shot_ms), keepName=True, subfolder=subfolder, note=note)
        url, off, retry = s["uploadUrl"], 0, 0
        with open(path, "rb") as f:
            while off < size:
                f.seek(off)
                data = f.read(CHUNK)
                end = off + len(data) - 1
                try:
                    st, val = self._put(url, data, {"Content-Range": f"bytes {off}-{end}/{size}",
                                                    "Content-Length": str(len(data))})
                    if st == "done":
                        if on_progress:
                            on_progress(size, size)
                        return s
                    off = val if val else end + 1
                    retry = 0
                    if on_progress:
                        on_progress(off, size)
                except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as e:
                    code = getattr(e, "code", None)
                    if code and code < 500 and code not in (408, 429):
                        raise
                    retry += 1
                    if retry > 6 or self.should_stop():
                        raise
                    if self.log:
                        self.log.warning("  送信エラー（%s）%d回目の再試行…", e, retry)
                    time.sleep(min(5 * retry, 60))
                    try:
                        q = self._query_offset(url, size)
                        if q >= size:
                            return s
                        off = q
                    except Exception:
                        pass  # 状態が取れなければ同じ位置から再送
        return s
