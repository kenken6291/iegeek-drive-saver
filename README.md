# ieGeek録画ドライブ保存（iegeek-drive-saver）

ieGeek Cam アプリでスマホに保存した録画を、Googleドライブの
`ieGeekCam録画/yyyy-MM-dd/` に自動で振り分けて保存するWebアプリ。

- 構成：GitHub Pages（index.html）＋ GAS（Code.gs）
- 動画本体はブラウザ → Drive に8MBずつ直接送信（GASの50MB制限なし、最大5GB）
- PIN認証（5回失敗で15分ロック）
- ファイル名：`撮影日時_元のファイル名`（例：`20261215_062806_VID_xxx.mp4`）

## セットアップ

### 1. GAS
1. https://script.google.com で新規プロジェクト作成（名前：iegeek-drive-saver）
2. `Code.gs` を貼り付け
3. プロジェクトの設定 →「appsscript.json をエディタで表示」をON → `appsscript.json` を貼り付け
4. 関数 `setup` を選んで実行 → 権限を許可 → 実行ログに **PIN** と保存先フォルダURLが出る
5. デプロイ → 新しいデプロイ → 種類「ウェブアプリ」
   - 実行ユーザー：自分
   - アクセス：全員
6. 発行された `/exec` のURLを控える

※ PINを変えたいとき：プロジェクトの設定 → スクリプトプロパティ「PIN」を書き換え

### 2. GitHub Pages
1. リポジトリ `iegeek-drive-saver` を作成し `index.html` を置く
2. Settings → Pages → main / root で公開
3. `https://kenken6291.github.io/iegeek-drive-saver/` を開き、GASのURLとPINを入力

※ 別のドメインで公開する場合は `Code.gs` の `ALLOWED_ORIGINS` に追加してください。

## 使い方
1. ieGeek Cam のライブ画面で「録画」→ スマホに動画が保存される
2. このページ →「動画を選ぶ」→ ギャラリーから選択（複数可）
3. 「ドライブに保存する」

## PCで24時間録画したいとき（RTSP対応カメラのみ）
`rtsp/README_RTSP.md` を参照。同じGASを使い、`ieGeekCam録画/常時録画/日付/` に自動保存します。

## うまくいかないとき
| 症状 | 対処 |
|---|---|
| 「Driveの準備に失敗 403」 | setup() を再実行して Drive 権限を許可し直す |
| 送信が0%で止まる | ページのURLが `ALLOWED_ORIGINS` に入っているか確認 |
| Code.gs を直したのに反映されない | デプロイを管理 → 編集 → バージョン「新バージョン」で更新 |
