/**
 * ieGeek録画ドライブ保存（iegeek-drive-saver）GAS側  v3.2
 *
 * 役割：
 *  - PIN認証（5回失敗で15分ロック）
 *  - Google Drive の「再開可能アップロード」セッションを発行
 *    → 動画本体はブラウザ／PCから Drive へ直接分割送信（GASの50MB制限を回避）
 *  - 保存先
 *      スマホから手動保存 : ieGeekCam録画/yyyy-MM-dd/
 *      PCの常時録画       : ieGeekCam録画/常時録画/yyyy-MM-dd/
 *      SDカードのコピー   : ieGeekCam録画/SDカード/yyyy-MM-dd/
 *      スマホから自動取り込み :
 *        ・保存先フォルダの直下に同期アプリが置いた動画 → 動かさずにそのままカレンダーに表示
 *          （同期アプリが「消えた」と判断して再送しないよう、移動しない）
 *          ファイル名の日時を使用　例）pp_20261215083108.mp4 → 12/15 08:31:08
 *        ・_取り込み/ に置いた動画 → 5分ごとに日付フォルダへ移動（autoSortInbox）
 *  - カレンダー表示用：月ごとの件数（month）、日ごとの一覧（day）
 *  - 「常時録画」で始まるフォルダの古い日付フォルダを自動削除（既定14日。完全削除なのでゴミ箱で容量を食わない）
 *
 * 初回：setup() を1回実行 → ログに PIN とフォルダURL が出る（毎日の自動削除トリガーも登録）
 * 変更：スクリプトプロパティ
 *        PIN            … PIN
 *        RETENTION_DAYS … 常時録画を残す日数（0なら削除しない）
 *        FOLDER_ID      … 使いません（保存先は下の ROOT_FOLDER_ID で固定）
 */

const PROP = PropertiesService.getScriptProperties();
const ROOT_FOLDER_NAME = 'ieGeekCam録画';
// 監視カメラの動画フォルダ（同期アプリの送り先）。ここを保存先として使う
// https://drive.google.com/drive/folders/1tH6DPo5RCV05DcGN8WeGXLLzFGPmuDdX
const ROOT_FOLDER_ID = '1tH6DPo5RCV05DcGN8WeGXLLzFGPmuDdX';
const ALLOWED_ORIGINS = [
  'https://kenken6291.github.io',
  'http://localhost:8080',
  'http://127.0.0.1:8080'
];
const MAX_SIZE = 5 * 1024 * 1024 * 1024; // 5GB
const MAX_FAIL = 5;
const LOCK_SEC = 15 * 60;
const DEFAULT_RETENTION_DAYS = 14;
const INBOX_NAME = '_取り込み';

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

  // 5分ごとに「_取り込み」フォルダを仕分け
  getInbox_();
  ScriptApp.getProjectTriggers()
    .filter(function (t) { return t.getHandlerFunction() === 'autoSortInbox'; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('autoSortInbox').timeBased().everyMinutes(5).create();

  Logger.log('PIN: ' + PROP.getProperty('PIN'));
  Logger.log('保存先フォルダ: ' + folder.getUrl());
  Logger.log('常時録画の保持日数: ' + PROP.getProperty('RETENTION_DAYS'));
  Logger.log('自動取り込みフォルダ: ' + getInbox_().getUrl());
}

/* ===== エントリポイント ===== */
function doGet() {
  return json_({ ok: true, app: 'iegeek-drive-saver', v: 3.2 });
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
      case 'month': return json_(month_(req.ym));
      case 'day':  return json_(day_(req.date));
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
  CacheService.getScriptCache().remove('month_' + Utilities.formatDate(shot, tz, 'yyyy-MM')); // カレンダーを更新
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
  looseFiles_().forEach(function (x) {
    const f = x.file;
    items.push({ name: f.getName(), size: f.getSize(), url: f.getUrl(), date: x.date,
                 t: f.getDateCreated().getTime() });
  });
  items.sort(function (a, b) { return b.t - a.t; });
  return { ok: true, rootUrl: root.getUrl(), items: items.slice(0, 30) };
}

/* ===== カレンダー ===== */
// 保存先フォルダの直下に置かれた動画（同期アプリの送り先）を日付つきで返す
const LOOSE_SOURCE = 'スマホ自動';
function looseFiles_() {
  const root = getRootFolder_();
  const tz = Session.getScriptTimeZone() || 'Asia/Tokyo';
  const out = [];
  const fi = root.getFiles();
  while (fi.hasNext()) {
    const f = fi.next();
    const mime = f.getMimeType();
    if (!/^(video|image)\//.test(mime)) continue;
    const shot = shotFromName_(f.getName()) || f.getDateCreated();
    out.push({ file: f, date: Utilities.formatDate(shot, tz, 'yyyy-MM-dd'),
               time: Utilities.formatDate(shot, tz, 'HH:mm:ss') });
  }
  return out;
}

const DATE_NAME_RE = /^\d{4}-\d{2}-\d{2}$/;

// 保存元ごとの「日付フォルダの親」一覧：スマホ保存は直下、その他はサブフォルダ
function sources_() {
  const root = getRootFolder_();
  const list = [{ name: 'スマホ保存', folder: root }];
  const it = root.getFolders();
  while (it.hasNext()) {
    const f = it.next();
    const n = f.getName();
    if (!DATE_NAME_RE.test(n) && n.charAt(0) !== '_') list.push({ name: n, folder: f });
  }
  return list;
}

// ym = 'yyyy-MM' → { days: { 'yyyy-MM-dd': { 保存元: 件数 } }, sources: [...] }
function month_(ym) {
  if (!/^\d{4}-\d{2}$/.test(String(ym || ''))) throw new Error('年月の形式が不正です');
  const cache = CacheService.getScriptCache();
  const ck = 'month_' + ym;
  const tz = Session.getScriptTimeZone() || 'Asia/Tokyo';
  const isPast = ym < Utilities.formatDate(new Date(), tz, 'yyyy-MM');
  const hit = cache.get(ck);
  if (hit) return JSON.parse(hit);

  const days = {};
  const srcNames = [];
  sources_().forEach(function (src) {
    srcNames.push(src.name);
    const it = src.folder.getFolders();
    while (it.hasNext()) {
      const d = it.next();
      const n = d.getName();
      if (!DATE_NAME_RE.test(n) || n.indexOf(ym) !== 0) continue;
      let c = 0;
      const fi = d.getFiles();
      while (fi.hasNext()) { fi.next(); c++; }
      if (!c) continue;
      days[n] = days[n] || {};
      days[n][src.name] = c;
    }
  });
  looseFiles_().forEach(function (x) {
    if (x.date.indexOf(ym) !== 0) return;
    days[x.date] = days[x.date] || {};
    days[x.date][LOOSE_SOURCE] = (days[x.date][LOOSE_SOURCE] || 0) + 1;
  });
  srcNames.push(LOOSE_SOURCE);
  const res = { ok: true, ym: ym, days: days, sources: srcNames };
  cache.put(ck, JSON.stringify(res), isPast ? 3600 : 120); // 今月は2分、過去月は1時間キャッシュ
  return res;
}

// date = 'yyyy-MM-dd' → その日のファイル一覧（時刻順）
function day_(date) {
  if (!DATE_NAME_RE.test(String(date || ''))) throw new Error('日付の形式が不正です');
  const tz = Session.getScriptTimeZone() || 'Asia/Tokyo';
  const items = [];
  sources_().forEach(function (src) {
    const it = src.folder.getFoldersByName(date);
    while (it.hasNext()) {
      const fi = it.next().getFiles();
      while (fi.hasNext()) {
        const x = fi.next();
        const name = x.getName();
        const m = name.match(/(\d{8})_(\d{6})/);
        let hms;
        if (m && m[1] === date.replace(/-/g, '')) {
          hms = m[2].slice(0, 2) + ':' + m[2].slice(2, 4) + ':' + m[2].slice(4, 6);
        } else {
          hms = Utilities.formatDate(x.getDateCreated(), tz, 'HH:mm:ss');
        }
        items.push({
          id: x.getId(), name: name, size: x.getSize(), mime: x.getMimeType(),
          url: x.getUrl(), source: src.name, time: hms
        });
      }
    }
  });
  looseFiles_().forEach(function (x) {
    if (x.date !== date) return;
    const f = x.file;
    items.push({ id: f.getId(), name: f.getName(), size: f.getSize(), mime: f.getMimeType(),
                 url: f.getUrl(), source: LOOSE_SOURCE, time: x.time });
  });
  items.sort(function (a, b) { return a.time.localeCompare(b.time); });
  return { ok: true, date: date, items: items };
}

/* ===== スマホからの自動取り込み（トリガーで5分ごと） ===== */
function getInbox_() {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try { return getChildFolder_(getRootFolder_(), INBOX_NAME); }
  finally { lock.releaseLock(); }
}

// 「_取り込み」に置かれた動画・写真を、撮影日の日付フォルダへ移動（移動してよい場合用）
function autoSortInbox() {
  const root = getRootFolder_();
  const tz = Session.getScriptTimeZone() || 'Asia/Tokyo';
  const cache = CacheService.getScriptCache();
  const started = Date.now();
  let moved = 0;
  const fi = getInbox_().getFiles();
  while (fi.hasNext()) {
    if (Date.now() - started > 4 * 60 * 1000) break; // 実行時間の上限対策（残りは次回）
    const f = fi.next();
    const mime = f.getMimeType();
    if (!/^(video|image)\//.test(mime) && !/\.(264|265|h264|h265|hevc)$/i.test(f.getName())) continue;
    if (Date.now() - f.getLastUpdated().getTime() < 60 * 1000) continue; // 同期直後は次回に回す

    const shot = shotFromName_(f.getName()) || f.getDateCreated();
    const date = Utilities.formatDate(shot, tz, 'yyyy-MM-dd');
    const folder = getDateFolder_(date, '');
    let name = sanitize_(f.getName());
    if (!/^\d{8}_\d{6}_/.test(name)) name = Utilities.formatDate(shot, tz, 'yyyyMMdd_HHmmss') + '_' + name;
    // 同じ名前がすでにあれば（同期のやり直し等）重複として捨てる
    if (folder.getFilesByName(name).hasNext()) { f.setTrashed(true); continue; }
    f.setName(name);
    f.setDescription('スマホから自動取り込み');
    f.moveTo(folder);
    cache.remove('month_' + date.slice(0, 7));
    moved++;
  }
  if (moved) Logger.log('自動取り込み: ' + moved + '件を仕分けしました');
}

// ファイル名から撮影日時を推定（VID_20261215_062806.mp4 / 20261215062806.mp4 / 2026-12-15_06-28-06 等）
function shotFromName_(name) {
  const m = String(name).match(/(20\d{2})[-_]?(0[1-9]|1[0-2])[-_]?(0[1-9]|[12]\d|3[01])[-_ T]?([01]\d|2[0-3])[-_:]?([0-5]\d)[-_:]?([0-5]\d)?/);
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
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
    if (sub.getName().indexOf('常時録画') !== 0) continue; // スマホ保存・SDカード分は消さない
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
  if (ROOT_FOLDER_ID) {
    try { return DriveApp.getFolderById(ROOT_FOLDER_ID); }
    catch (e) { throw new Error('監視カメラフォルダを開けません（ROOT_FOLDER_IDとGASのアカウントを確認）'); }
  }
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
