/**
 * ieGeek録画ドライブ保存（iegeek-drive-saver）GAS側  v2
 *
 * 役割：
 *  - PIN認証（5回失敗で15分ロック）
 *  - Google Drive の「再開可能アップロード」セッションを発行
 *    → 動画本体はブラウザ／PCから Drive へ直接分割送信（GASの50MB制限を回避）
 *  - 保存先
 *      スマホから手動保存 : ieGeekCam録画/yyyy-MM-dd/
 *      PCの常時録画       : ieGeekCam録画/常時録画/yyyy-MM-dd/
 *  - 常時録画の古い日付フォルダを自動削除（既定14日。完全削除なのでゴミ箱で容量を食わない）
 *
 * 初回：setup() を1回実行 → ログに PIN とフォルダURL が出る（毎日の自動削除トリガーも登録）
 * 変更：スクリプトプロパティ
 *        PIN            … PIN
 *        RETENTION_DAYS … 常時録画を残す日数（0なら削除しない）
 */

const PROP = PropertiesService.getScriptProperties();
const ROOT_FOLDER_NAME = 'ieGeekCam録画';
const ALLOWED_ORIGINS = [
  'https://kenken6291.github.io',
  'http://localhost:8080',
  'http://127.0.0.1:8080'
];
const MAX_SIZE = 5 * 1024 * 1024 * 1024; // 5GB
const MAX_FAIL = 5;
const LOCK_SEC = 15 * 60;
const DEFAULT_RETENTION_DAYS = 14;

/* ===== 初回セットアップ ===== */
function setup() {
  if (!PROP.getProperty('PIN')) {
    PROP.setProperty('PIN', String(Math.floor(100000 + Math.random() * 900000)));
  }
  if (!PROP.getProperty('RETENTION_DAYS')) {
    PROP.setProperty('RETENTION_DAYS', String(DEFAULT_RETENTION_DAYS));
  }
  const folder = getRootFolder_();

  // 毎日4時台に古い常時録画を削除
  ScriptApp.getProjectTriggers()
    .filter(function (t) { return t.getHandlerFunction() === 'cleanupOld'; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('cleanupOld').timeBased().everyDays(1).atHour(4).create();

  Logger.log('PIN: ' + PROP.getProperty('PIN'));
  Logger.log('保存先フォルダ: ' + folder.getUrl());
  Logger.log('常時録画の保持日数: ' + PROP.getProperty('RETENTION_DAYS'));
}

/* ===== エントリポイント ===== */
function doGet() {
  return json_({ ok: true, app: 'iegeek-drive-saver', v: 2 });
}

function doPost(e) {
  let req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: 'リクエスト形式が不正です' });
  }
  try {
    const auth = checkPin_(req.pin);
    if (!auth.ok) return json_(auth);

    switch (req.action) {
      case 'auth': return json_({ ok: true, rootUrl: getRootFolder_().getUrl() });
      case 'init': return json_(initUpload_(req));
      case 'list': return json_(listRecent_());
      default:     return json_({ ok: false, error: '不明な操作です' });
    }
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

/* ===== PIN認証（失敗回数ロック付き） ===== */
function checkPin_(pin) {
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get('pin_fail') || 0);
  if (fails >= MAX_FAIL) {
    return { ok: false, error: 'PINを続けて間違えたため15分ロック中です' };
  }
  const real = PROP.getProperty('PIN');
  if (!real) return { ok: false, error: 'GASで setup() を先に実行してください' };
  if (String(pin || '') !== real) {
    cache.put('pin_fail', String(fails + 1), LOCK_SEC);
    return { ok: false, error: 'PINが違います（残り' + (MAX_FAIL - fails - 1) + '回）' };
  }
  cache.remove('pin_fail');
  return { ok: true };
}

/* ===== アップロードセッション発行 ===== */
function initUpload_(req) {
  const size = Number(req.size);
  if (!req.fileName || !size) throw new Error('ファイル情報が足りません');
  if (size > MAX_SIZE) throw new Error('5GBを超えるファイルは保存できません');

  const mime = String(req.mimeType || 'video/mp4');
  if (!/^(video|image)\//.test(mime)) throw new Error('動画か画像のみ保存できます');

  const origin = ALLOWED_ORIGINS.indexOf(req.origin) >= 0 ? req.origin : ALLOWED_ORIGINS[0];
  const tz = Session.getScriptTimeZone() || 'Asia/Tokyo';
  const shot = req.lastModified ? new Date(Number(req.lastModified)) : new Date();
  const sub = req.subfolder ? sanitize_(req.subfolder).slice(0, 40) : '';
  const folder = getDateFolder_(Utilities.formatDate(shot, tz, 'yyyy-MM-dd'), sub);
  const name = req.keepName
    ? sanitize_(req.fileName)
    : Utilities.formatDate(shot, tz, 'yyyyMMdd_HHmmss') + '_' + sanitize_(req.fileName);

  const res = UrlFetchApp.fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink,size',
    {
      method: 'post',
      contentType: 'application/json; charset=UTF-8',
      headers: {
        Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
        'X-Upload-Content-Type': mime,
        'X-Upload-Content-Length': String(size),
        Origin: origin // ブラウザから直接PUTするためのCORS許可（PCからの送信には影響なし）
      },
      payload: JSON.stringify({
        name: name,
        parents: [folder.getId()],
        description: 'ieGeek Cam から保存（' + (req.note || '') + '）'
      }),
      muteHttpExceptions: true
    }
  );

  if (res.getResponseCode() !== 200) {
    throw new Error('Driveの準備に失敗: ' + res.getResponseCode() + ' ' + res.getContentText().slice(0, 200));
  }
  const h = res.getAllHeaders();
  const uploadUrl = h['Location'] || h['location'];
  if (!uploadUrl) throw new Error('アップロードURLを取得できませんでした');

  return {
    ok: true, uploadUrl: uploadUrl, name: name,
    folder: (sub ? sub + '/' : '') + folder.getName()
  };
}

/* ===== 最近の保存一覧（手動保存分：直近7日のフォルダから最大30件） ===== */
function listRecent_() {
  const root = getRootFolder_();
  const folders = [];
  const it = root.getFolders();
  while (it.hasNext()) {
    const f = it.next();
    if (/^\d{4}-\d{2}-\d{2}$/.test(f.getName())) folders.push(f);
  }
  folders.sort(function (a, b) { return b.getName().localeCompare(a.getName()); });

  const items = [];
  folders.slice(0, 7).forEach(function (f) {
    const fi = f.getFiles();
    while (fi.hasNext()) {
      const x = fi.next();
      items.push({
        name: x.getName(), size: x.getSize(), url: x.getUrl(),
        date: f.getName(), t: x.getDateCreated().getTime()
      });
    }
  });
  items.sort(function (a, b) { return b.t - a.t; });
  return { ok: true, rootUrl: root.getUrl(), items: items.slice(0, 30) };
}

/* ===== 古い常時録画の自動削除（トリガーから毎日実行） ===== */
function cleanupOld() {
  const days = Number(PROP.getProperty('RETENTION_DAYS') || DEFAULT_RETENTION_DAYS);
  if (!days || days <= 0) return;
  const tz = Session.getScriptTimeZone() || 'Asia/Tokyo';
  const cutoff = Utilities.formatDate(new Date(Date.now() - days * 86400000), tz, 'yyyy-MM-dd');
  const root = getRootFolder_();
  const subs = root.getFolders();
  let removed = 0;

  while (subs.hasNext()) {
    const sub = subs.next();
    if (/^\d{4}-\d{2}-\d{2}$/.test(sub.getName())) continue; // 手動保存分は消さない
    const dates = sub.getFolders();
    while (dates.hasNext()) {
      const d = dates.next();
      const n = d.getName();
      if (/^\d{4}-\d{2}-\d{2}$/.test(n) && n < cutoff) {
        // 完全削除（ゴミ箱に入れると容量を消費し続けるため）
        const r = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + d.getId(), {
          method: 'delete',
          headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
          muteHttpExceptions: true
        });
        if (r.getResponseCode() === 204) removed++;
        else Logger.log('削除失敗 ' + sub.getName() + '/' + n + ': ' + r.getContentText());
      }
    }
  }
  Logger.log('古い常時録画フォルダを ' + removed + ' 件削除（' + cutoff + ' より前）');
}

/* ===== フォルダ ===== */
function getRootFolder_() {
  const id = PROP.getProperty('FOLDER_ID');
  if (id) {
    try { return DriveApp.getFolderById(id); } catch (e) { /* 消されていたら作り直す */ }
  }
  const f = DriveApp.createFolder(ROOT_FOLDER_NAME);
  PROP.setProperty('FOLDER_ID', f.getId());
  return f;
}

function getChildFolder_(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

function getDateFolder_(dateStr, sub) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    let parent = getRootFolder_();
    if (sub) parent = getChildFolder_(parent, sub);
    return getChildFolder_(parent, dateStr);
  } finally {
    lock.releaseLock();
  }
}

/* ===== 共通 ===== */
function sanitize_(s) {
  return String(s).replace(/[\\/:*?"<>|#%&{}$!'@+`=]/g, '_').slice(0, 100);
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
