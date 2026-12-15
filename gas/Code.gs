/**
 * ieGeek録画ドライブ保存（iegeek-drive-saver）GAS側  v5
 *
 * 役割：
 *  - Googleログイン認証：管理者（OWNER_EMAIL）と、管理者が許可したメンバーだけが使える
 *      権限 owner … 全部＋メンバー管理 ／ edit … 閲覧＋保存・削除 ／ view … 閲覧（カレンダー・再生）のみ
 *      メンバーを追加すると「監視カメラ」フォルダの閲覧権限も付与（再生に必要・通知メールなし）
 *  - PIN認証（PC用スクリプト sdcopy.py / recorder.py 専用。アップロードだけ可能。5回失敗で15分ロック）
 *  - Google Drive の「再開可能アップロード」セッションを発行
 *    → 動画本体はブラウザ／PCから Drive へ直接分割送信（GASの50MB制限を回避）
 *  - 保存先
 *      スマホから手動保存 : ieGeekCam録画/yyyy-MM-dd/
 *      PCの常時録画       : ieGeekCam録画/常時録画/yyyy-MM-dd/
 *      SDカードのコピー   : ieGeekCam録画/SDカード/yyyy-MM-dd/
 *      スマホから自動取り込み :
 *        ・保存先フォルダの直下に同期アプリが置いた動画 → 動かさずにそのままカレンダーに表示
 *          （同期アプリが「消えた」と判断して再送しないよう、移動しない）
 *          日時は「映像に写っている日時（左上の焼き込み文字）」をGeminiで読み取って使う
 *          （ファイル名の日時は“保存した時刻”なので、読み取れるまでの仮の日時としてだけ使う）
 *          結果は _system/映像時刻.json に記録（動画ファイル自体は一切変更しない）
 *        ・_取り込み/ に置いた動画 → 5分ごとに日付フォルダへ移動（autoSortInbox）
 *  - カレンダー表示用：月ごとの件数（month）、日ごとの一覧（day）
 *  - 削除（delete）：ゴミ箱へ移動（30日間は復元可）。同期アプリが同じ動画を送り直しても自動でゴミ箱へ
 *  - 「常時録画」で始まるフォルダの古い日付フォルダを自動削除（既定14日。完全削除なのでゴミ箱で容量を食わない）
 *
 * 初回：setup() を1回実行 → ログに PIN とフォルダURL が出る（毎日の自動削除トリガーも登録）
 * 変更：スクリプトプロパティ
 *        GOOGLE_CLIENT_ID … GoogleログインのOAuthクライアントID（必須）
 *        MEMBERS        … 許可したメンバー（画面の「メンバー」タブで管理。手で編集しない）
 *        PIN            … PC用スクリプトのPIN
 *        RETENTION_DAYS … 常時録画を残す日数（0なら削除しない）
 *        FOLDER_ID      … 使いません（保存先は下の ROOT_FOLDER_ID で固定）
 *        GEMINI_API_KEY … 映像の日時を読み取るためのGemini APIキー（必須）
 *        GEMINI_MODEL   … 使うモデル（省略時 gemini-flash-latest）
 */

const PROP = PropertiesService.getScriptProperties();
// このサイトの管理者。この人と、この人が許可したGoogleアカウントだけが使える
const OWNER_EMAIL = 'aksaginuma@gmail.com';
const ROLE_RANK = { view: 1, edit: 2, owner: 3 };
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
const SYSTEM_NAME = '_system';
const OSD_INDEX_NAME = '映像時刻.json';
const DEFAULT_GEMINI_MODEL = 'gemini-flash-latest';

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

  // 5分ごとに映像の日時を読み取り
  ScriptApp.getProjectTriggers()
    .filter(function (t) { return t.getHandlerFunction() === 'scanVideoTimes'; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('scanVideoTimes').timeBased().everyMinutes(5).create();

  Logger.log('管理者: ' + OWNER_EMAIL + '（GASの実行アカウント: ' + Session.getEffectiveUser().getEmail() + '）');
  Logger.log('GoogleクライアントID: ' + (PROP.getProperty('GOOGLE_CLIENT_ID') ? '設定済み' : '★未設定（ログインできません）'));
  Logger.log('PIN（PC用）: ' + PROP.getProperty('PIN'));
  Logger.log('保存先フォルダ: ' + folder.getUrl());
  Logger.log('常時録画の保持日数: ' + PROP.getProperty('RETENTION_DAYS'));
  Logger.log('自動取り込みフォルダ: ' + getInbox_().getUrl());
  Logger.log('Gemini APIキー: ' + (PROP.getProperty('GEMINI_API_KEY') ? '設定済み' : '★未設定（映像の日時を読めません）'));
}

/* ===== エントリポイント ===== */
// ログイン画面の準備用（クライアントIDは公開されても問題ない値）
function doGet() {
  return json_({ ok: true, app: 'iegeek-drive-saver', v: 5,
                 clientId: PROP.getProperty('GOOGLE_CLIENT_ID') || '' });
}

function doPost(e) {
  let req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: 'リクエスト形式が不正です' });
  }
  try {
    const who = authenticate_(req);
    if (!who.ok) return json_(who);

    // 操作ごとに必要な権限
    const need = { auth: 'view', list: 'view', month: 'view', day: 'view',
                   init: 'edit', 'delete': 'edit',
                   members: 'owner', addMember: 'owner', removeMember: 'owner' }[req.action];
    if (!need) return json_({ ok: false, error: '不明な操作です' });
    if (who.via === 'pin') {
      if (req.action !== 'auth' && req.action !== 'init') {
        return json_({ ok: false, code: 'forbidden', error: 'PINではアップロードしかできません' });
      }
    } else if ((ROLE_RANK[who.role] || 0) < ROLE_RANK[need]) {
      return json_({ ok: false, code: 'forbidden', error: 'この操作の権限がありません' });
    }

    switch (req.action) {
      case 'auth': return json_({ ok: true, rootUrl: getRootFolder_().getUrl(),
                                  email: who.email, role: who.role, owner: OWNER_EMAIL });
      case 'init': return json_(initUpload_(req));
      case 'list': return json_(listRecent_());
      case 'month': return json_(month_(req.ym));
      case 'day':  return json_(day_(req.date));
      case 'delete': return json_(deleteFile_(req.id));
      case 'members': return json_(listMembers_());
      case 'addMember': return json_(addMember_(req.email, req.role));
      case 'removeMember': return json_(removeMember_(req.email));
    }
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

/* ===== 認証（Googleログイン／PC用PIN） ===== */
function authenticate_(req) {
  if (req.idToken) {
    const v = verifyIdToken_(req.idToken);
    if (!v.ok) return v;
    const role = roleOf_(v.email);
    if (!role) {
      return { ok: false, code: 'not_member', email: v.email,
               error: 'このGoogleアカウント（' + v.email + '）には利用の許可がありません。' +
                      OWNER_EMAIL + ' に許可を依頼してください。' };
    }
    return { ok: true, email: v.email, role: role, via: 'google' };
  }
  if (req.pin !== undefined && req.pin !== null && req.pin !== '') {
    const r = checkPin_(req.pin);
    if (!r.ok) return r;
    return { ok: true, email: '(PC)', role: 'edit', via: 'pin' };
  }
  return { ok: false, code: 'login', error: 'Googleアカウントでログインしてください' };
}

// GoogleのIDトークンを検証してメールアドレスを返す（結果は数分キャッシュ）
function verifyIdToken_(token) {
  const clientId = PROP.getProperty('GOOGLE_CLIENT_ID');
  if (!clientId) return { ok: false, code: 'setup', error: '管理者がGOOGLE_CLIENT_IDを設定していません' };
  const cache = CacheService.getScriptCache();
  const ck = 'tok_' + Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token)).slice(0, 40);
  const hit = cache.get(ck);
  if (hit) return { ok: true, email: hit };

  const r = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(token),
                              { muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) return { ok: false, code: 'login', error: 'ログインの有効期限が切れました。もう一度ログインしてください' };
  const j = JSON.parse(r.getContentText());
  const now = Math.floor(Date.now() / 1000);
  const issOk = j.iss === 'accounts.google.com' || j.iss === 'https://accounts.google.com';
  if (j.aud !== clientId || !issOk || String(j.email_verified) !== 'true' || Number(j.exp) <= now) {
    return { ok: false, code: 'login', error: 'ログイン情報を確認できませんでした。もう一度ログインしてください' };
  }
  const email = String(j.email).toLowerCase();
  cache.put(ck, email, Math.max(1, Math.min(300, Number(j.exp) - now)));
  return { ok: true, email: email };
}

function loadMembers_() {
  try { return JSON.parse(PROP.getProperty('MEMBERS') || '{}'); } catch (e) { return {}; }
}

function roleOf_(email) {
  email = String(email || '').toLowerCase();
  if (email === OWNER_EMAIL.toLowerCase()) return 'owner';
  const m = loadMembers_()[email];
  return m && ROLE_RANK[m.role] ? m.role : null;
}

/* ===== メンバー管理（管理者だけ） ===== */
function listMembers_() {
  const m = loadMembers_();
  const list = Object.keys(m).sort().map(function (e) {
    return { email: e, role: m[e].role, added: m[e].added || '', shared: !!m[e].permId };
  });
  return { ok: true, owner: OWNER_EMAIL, members: list };
}

function addMember_(email, role) {
  email = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('メールアドレスの形式が正しくありません');
  if (email === OWNER_EMAIL.toLowerCase()) throw new Error('管理者は最初から使えます');
  if (role !== 'view' && role !== 'edit') throw new Error('権限の指定が不正です');
  const m = loadMembers_();
  const rec = m[email] || { added: new Date().toISOString() };
  rec.role = role;
  let warning = '';
  if (!rec.permId) {
    try { rec.permId = shareFolder_(email); }
    catch (e) { warning = '（フォルダの共有に失敗：' + String(e.message || e).slice(0, 80) + '。再生できない場合があります）'; }
  }
  m[email] = rec;
  PROP.setProperty('MEMBERS', JSON.stringify(m));
  return { ok: true, email: email, role: role, warning: warning };
}

function removeMember_(email) {
  email = String(email || '').trim().toLowerCase();
  const m = loadMembers_();
  if (!m[email]) throw new Error('メンバーに登録されていません');
  let warning = '';
  try { unshareFolder_(email, m[email].permId); }
  catch (e) { warning = '（フォルダの共有解除に失敗：' + String(e.message || e).slice(0, 80) + '）'; }
  delete m[email];
  PROP.setProperty('MEMBERS', JSON.stringify(m));
  return { ok: true, email: email, warning: warning };
}

// 監視カメラフォルダを閲覧のみで共有（通知メールは送らない）→ 権限IDを返す
function shareFolder_(email) {
  const r = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + ROOT_FOLDER_ID +
      '/permissions?sendNotificationEmail=false&supportsAllDrives=true&fields=id', {
    method: 'post', contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    payload: JSON.stringify({ type: 'user', role: 'reader', emailAddress: email }),
    muteHttpExceptions: true
  });
  if (r.getResponseCode() !== 200) throw new Error(r.getResponseCode() + ' ' + r.getContentText().slice(0, 100));
  return JSON.parse(r.getContentText()).id;
}

function unshareFolder_(email, permId) {
  if (permId) {
    const r = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + ROOT_FOLDER_ID +
        '/permissions/' + encodeURIComponent(permId) + '?supportsAllDrives=true', {
      method: 'delete', headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
      muteHttpExceptions: true
    });
    if (r.getResponseCode() === 204 || r.getResponseCode() === 404) return;
    throw new Error(r.getResponseCode() + ' ' + r.getContentText().slice(0, 100));
  }
  getRootFolder_().removeViewer(email);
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
  const idx = loadOsdIndex_().data;
  const deleted = idx._deleted || {};
  const out = [];
  const fi = root.getFiles();
  while (fi.hasNext()) {
    const f = fi.next();
    const mime = f.getMimeType();
    if (!/^(video|image)\//.test(mime)) continue;
    if (deleted[f.getName()]) continue; // 削除済み（同期アプリが送り直したもの）
    const saved = shotFromName_(f.getName()) || f.getDateCreated();
    const rec = idx[f.getId()];
    if (rec && rec.t) {
      // 映像に写っている日時（"yyyy-MM-dd HH:mm:ss"）
      out.push({ file: f, date: rec.t.slice(0, 10), time: rec.t.slice(11, 19), osd: true,
                 saved: Utilities.formatDate(saved, tz, 'yyyy-MM-dd HH:mm') });
    } else {
      out.push({ file: f, date: Utilities.formatDate(saved, tz, 'yyyy-MM-dd'),
                 time: Utilities.formatDate(saved, tz, 'HH:mm:ss'), osd: false,
                 saved: Utilities.formatDate(saved, tz, 'yyyy-MM-dd HH:mm') });
    }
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
                 url: f.getUrl(), source: LOOSE_SOURCE, time: x.time,
                 osd: x.osd, saved: x.saved });
  });
  items.sort(function (a, b) { return a.time.localeCompare(b.time); });
  return { ok: true, date: date, items: items };
}

/* ===== 削除（ゴミ箱へ移動） ===== */
function deleteFile_(id) {
  if (!id) throw new Error('ファイルが指定されていません');
  let f;
  try { f = DriveApp.getFileById(id); } catch (e) { throw new Error('ファイルが見つかりません（すでに削除済みかもしれません）'); }
  const rootId = getRootFolder_().getId();
  // 保存先フォルダの中（3階層まで）のファイルだけ削除できる
  let parent = null, inside = false, depth = 0;
  let ps = f.getParents();
  while (ps.hasNext() && depth < 4) {
    const p = ps.next();
    if (!parent) parent = p;
    if (p.getId() === rootId) { inside = true; break; }
    ps = p.getParents();
    depth++;
  }
  if (!inside) throw new Error('このファイルは削除できません');
  if (!/^(video|image)\//.test(f.getMimeType())) throw new Error('動画・写真以外は削除できません');

  const tz = Session.getScriptTimeZone() || 'Asia/Tokyo';
  const cache = CacheService.getScriptCache();
  const ix = loadOsdIndex_();
  const rec = ix.data[id];
  if (rec && rec.t) cache.remove('month_' + rec.t.slice(0, 7));
  const saved = shotFromName_(f.getName()) || f.getDateCreated();
  cache.remove('month_' + Utilities.formatDate(saved, tz, 'yyyy-MM'));
  const m = f.getName().match(/(\d{4})(\d{2})\d{2}_\d{6}/);
  if (m) cache.remove('month_' + m[1] + '-' + m[2]);
  if (parent && parent.getName && /^\d{4}-\d{2}-\d{2}$/.test(parent.getName())) {
    cache.remove('month_' + parent.getName().slice(0, 7));
  }

  // 同期アプリの送り先（保存先フォルダの直下）なら、送り直されても出さないよう名前を記録
  if (parent && parent.getId() === rootId) {
    ix.data._deleted = ix.data._deleted || {};
    ix.data._deleted[f.getName()] = new Date().toISOString();
  }
  delete ix.data[id];
  saveOsdIndex_(ix);
  f.setTrashed(true);
  return { ok: true, name: f.getName() };
}

/* ===== 映像に写っている日時の読み取り（トリガーで5分ごと） ===== */
// 記録ファイル _system/映像時刻.json … { ファイルID: { t:'yyyy-MM-dd HH:mm:ss', tries:回数, at:記録日時 } }
function systemFolder_() {
  return getChildFolder_(getRootFolder_(), SYSTEM_NAME);
}

function loadOsdIndex_() {
  const it = systemFolder_().getFilesByName(OSD_INDEX_NAME);
  if (!it.hasNext()) return { file: null, data: {} };
  const f = it.next();
  try { return { file: f, data: JSON.parse(f.getBlob().getDataAsString('UTF-8') || '{}') }; }
  catch (e) { return { file: f, data: {} }; }
}

function saveOsdIndex_(ix) {
  const text = JSON.stringify(ix.data);
  if (ix.file) ix.file.setContent(text);
  else ix.file = systemFolder_().createFile(OSD_INDEX_NAME, text, 'application/json');
}

// 未読み取りの動画を探して、映像の日時を読み取る
function scanVideoTimes() {
  const key = PROP.getProperty('GEMINI_API_KEY');
  if (!key) { Logger.log('GEMINI_API_KEY が未設定です'); return; }
  const cache = CacheService.getScriptCache();
  if (cache.get('osd_running')) return; // 前回の実行がまだ動いている
  cache.put('osd_running', '1', 330);
  try {
    const ix = loadOsdIndex_();
    const tz = Session.getScriptTimeZone() || 'Asia/Tokyo';
    const started = Date.now();
    const fi = getRootFolder_().getFiles();
    let changed = false, done = 0;
    while (fi.hasNext()) {
      if (Date.now() - started > 4 * 60 * 1000 || done >= 40) break; // 残りは次回
      const f = fi.next();
      if (!/^video\//.test(f.getMimeType())) continue;
      if ((ix.data._deleted || {})[f.getName()]) { // 削除したのに送り直されたもの
        try { f.setTrashed(true); } catch (e) {}
        continue;
      }
      const id = f.getId();
      const rec = ix.data[id] || { tries: 0 };
      if (rec.t || rec.tries >= 6) continue; // 読み取り済み or 何度やってもダメ
      rec.tries++;
      rec.at = new Date().toISOString();
      done++;
      try {
        const img = videoThumbnail_(id);
        if (!img) { rec.note = 'サムネイル未作成'; ix.data[id] = rec; changed = true; continue; }
        const t = readOsdTime_(img, key);
        if (t) {
          rec.t = t; delete rec.note;
          // 保存日の月と映像の月、両方のカレンダーを更新
          const saved = shotFromName_(f.getName()) || f.getDateCreated();
          cache.remove('month_' + Utilities.formatDate(saved, tz, 'yyyy-MM'));
          cache.remove('month_' + t.slice(0, 7));
        } else {
          rec.note = '日時を読み取れず';
        }
      } catch (e) {
        rec.note = String(e.message || e).slice(0, 120);
      }
      ix.data[id] = rec;
      changed = true;
    }
    if (changed) saveOsdIndex_(ix);
    if (done) Logger.log('映像の日時読み取り: ' + done + '件を処理');
  } finally {
    cache.remove('osd_running');
  }
}

// 手動で全部読み直したいとき（記録を消してから実行）
function resetVideoTimes() {
  const ix = loadOsdIndex_();
  ix.data = { _deleted: ix.data._deleted || {} }; // 削除の記録は残す
  saveOsdIndex_(ix);
  Logger.log('記録を消しました。scanVideoTimes を実行してください');
}

// Driveが作る動画のサムネイル（映像の1コマ）を大きめのサイズで取得
function videoThumbnail_(fileId) {
  const token = ScriptApp.getOAuthToken();
  const meta = UrlFetchApp.fetch(
    'https://www.googleapis.com/drive/v3/files/' + fileId + '?fields=thumbnailLink,hasThumbnail',
    { headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
  if (meta.getResponseCode() === 200) {
    const link = JSON.parse(meta.getContentText()).thumbnailLink;
    if (link) {
      const big = link.replace(/=s\d+$/, '=s1600');
      const r = UrlFetchApp.fetch(big, { headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
      if (r.getResponseCode() === 200 && /^image\//.test(r.getBlob().getContentType() || '')) return r.getBlob();
    }
  }
  try { return DriveApp.getFileById(fileId).getThumbnail(); } catch (e) { return null; }
}

// Geminiで画像に焼き込まれた日時を読む → 'yyyy-MM-dd HH:mm:ss' または null
function readOsdTime_(blob, key) {
  const model = PROP.getProperty('GEMINI_MODEL') || DEFAULT_GEMINI_MODEL;
  const prompt = 'これは防犯カメラの映像の1コマです。画面の隅（多くは左上）に焼き込まれている撮影日時の文字を読み取り、' +
    'YYYY-MM-DD HH:MM:SS の形式だけを1行で返してください。日時の文字が無い・読めない場合は NONE とだけ返してください。';
  const body = {
    contents: [{ parts: [
      { inline_data: { mime_type: blob.getContentType() || 'image/jpeg', data: Utilities.base64Encode(blob.getBytes()) } },
      { text: prompt }
    ] }]
  };
  const r = UrlFetchApp.fetch(
    'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent',
    { method: 'post', contentType: 'application/json', payload: JSON.stringify(body),
      headers: { 'x-goog-api-key': key }, muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) throw new Error('Gemini ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 80));
  const j = JSON.parse(r.getContentText());
  const text = ((((j.candidates || [])[0] || {}).content || {}).parts || [])
    .map(function (p) { return p.text || ''; }).join(' ');
  return parseOsdText_(text);
}

// 読み取った文字から日時を取り出して検証
function parseOsdText_(text) {
  const m = String(text).replace(/[０-９]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); })
    .match(/(20\d{2})[-\/.年]\s*(\d{1,2})[-\/.月]\s*(\d{1,2})日?\s+(\d{1,2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const p = function (n) { return ('0' + n).slice(-2); };
  const y = +m[1], mo = +m[2], d = +m[3], h = +m[4], mi = +m[5], se = +m[6];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || se > 59) return null;
  return y + '-' + p(mo) + '-' + p(d) + ' ' + p(h) + ':' + p(mi) + ':' + p(se);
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
