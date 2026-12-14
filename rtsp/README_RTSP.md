# ieGeek RTSP 常時録画 → Googleドライブ自動保存

家のPC（またはラズパイ）がカメラの映像を24時間録画し、
10分ごとの動画を Googleドライブ `ieGeekCam録画/常時録画/日付/` に自動保存します。

```
ieGeekカメラ ──RTSP──▶ 家のPC（recorder.py＋ffmpeg）──▶ GAS ──▶ Googleドライブ
                       10分ごとにMP4             送信済みはPCから自動削除
```

- 動画本体はPCからドライブへ直接送信（GASを通らないので大きなファイルでもOK）
- カメラが切れたら自動で再接続、映像が止まったら自動で再起動
- ネットが落ちたらPCにためておき、復旧後にまとめて送信
- PCにたまりすぎたら（既定20GB）古い順に削除してディスクを守る
- ドライブ側は14日より古い常時録画を毎日自動で完全削除（容量対策）

> **前提**：PCとカメラが同じ家のWi-Fi/LANにあること。PCはスリープしない設定にしてください。

---

## 手順0：GASを更新（スマホ用ツールと共通）
1. 新しい `gas/Code.gs` と `gas/appsscript.json` に差し替え
2. `setup()` を実行 → 権限を許可（自動削除トリガーが登録されます）
3. デプロイを管理 → 編集 → バージョン「新バージョン」→ デプロイ（URLは変わりません）

## 手順1：ffmpeg と Python を入れる
**Windows**
1. Python：https://www.python.org から入れる（「Add python.exe to PATH」にチェック）
2. ffmpeg：PowerShellで `winget install Gyan.FFmpeg` → PCを再起動
3. 確認：コマンドプロンプトで `python --version` と `ffmpeg -version`

**Mac**：`brew install python ffmpeg`
**ラズパイ / Linux**：`sudo apt install python3 ffmpeg`

## 手順2：カメラのIPアドレスを調べる
- ieGeek Cam アプリ → カメラの設定（右上の歯車）→ デバイス情報 などにIPが出ることがあります
- 出なければ、ルーターの管理画面の「接続機器一覧」で探す
- ルーターで **このカメラのIPを固定（DHCP予約）** しておくと、あとでURLが変わりません

## 手順3：RTSPのURLを探す（probe.py）
```
python probe.py 192.168.1.50
```
パスワードを聞かれる（認証エラーが出る）場合：
```
python probe.py 192.168.1.50 --user admin --password カメラのパスワード
```
「✔ 成功」と出たURLを控えます。`/11` が高画質、`/12` が低画質です。

**「RTSPポートが開いていません」と出た場合**
このカメラはRTSPに対応していません（バッテリー式に多い）。
その場合はスマホ用ツール（index.html）を使ってください。

## 手順4：config.json を作る
`config.example.json` をコピーして `config.json` にし、書き換えます。

| 項目 | 意味 |
|---|---|
| camera_name | カメラの名前（ファイル名の先頭になる）例：玄関 |
| rtsp_url | 手順3で見つけたURL |
| gas_url | GASの `/exec` URL |
| pin | GASのPIN |
| segment_minutes | 何分ごとに区切るか（既定10） |
| drive_subfolder | ドライブ内のフォルダ名（既定「常時録画」） |
| record_audio | 音声も録るか（true/false） |
| keep_local_after_upload | 送信後もPCに残すか（既定false＝削除） |
| max_local_gb | PCに置いておく上限（GB） |
| ffmpeg | ffmpegの場所（通常そのままでOK） |

カメラが2台以上ある場合は、フォルダごとコピーして camera_name と rtsp_url を変えれば
同時に動かせます。

## 手順5：起動
- **Windows**：`start_recorder.bat` をダブルクリック
- **Mac/Linux**：`sh start_recorder.sh`

ログに「録画開始」→ 10分後に「送信完了」と出ればOK。
記録は `logs/recorder.log` にも残ります。

### Windowsで電源を入れたら自動で動かす
1. `Win + R` →「`shell:startup`」→ Enter
2. 開いたフォルダに `start_recorder.bat` の **ショートカット** を置く

### スリープさせない
設定 → システム → 電源 →「スリープ」を「なし」に

---

## SDカードのコピー（sdcopy.py）
カメラの電源を切ってからSDカードを抜き、PCに挿して実行します（config.json の gas_url / pin を使います）。

```
python sdcopy.py E:\ --list                 まず中身を確認（日付ごとの件数・形式）
python sdcopy.py E:\                        ドライブの「SDカード/日付/」へコピー
python sdcopy.py E:\ --pc C:\camrec\sd      PCにも日付フォルダでコピー
```
- 一度コピーしたものは `sd_copied.json` に記録され、次回は自動で飛ばします（何度実行してもOK）
- `.264` `.265` などの生データは ffmpeg でMP4に変換してから送ります（変換できない形式はそのまま）
- 撮影日時はフォルダ名・ファイル名（例 `20261208/083919.264`）から推定します
- 途中で止めても（Ctrl+C）次回は続きから
- ドライブのフォルダ名は config.json に `"sd_subfolder": "SDカード"` で変更できます
- `--list` の結果で形式が `.264` 等でなく見慣れない拡張子しかない場合は、その一覧を教えてください

## 容量の目安
| 画質 | 1日あたり | 14日分 |
|---|---|---|
| /11（高画質 約1.5Mbps） | 約16GB | 約220GB |
| /12（低画質 約0.3Mbps） | 約3GB | 約45GB |

無料のGoogleドライブ（15GB）では高画質は1日ももちません。
**低画質（/12）にする、保持日数を短くする（RETENTION_DAYS）、Google Oneの容量を増やす** のどれかで調整してください。
保持日数は GAS の「プロジェクトの設定」→ スクリプトプロパティ `RETENTION_DAYS` で変えられます。

## うまくいかないとき
| 症状 | 対処 |
|---|---|
| 「GASに接続できません」 | gas_url と pin を確認。GASを新バージョンでデプロイしたか確認 |
| 「録画が終了しました」が繰り返される | rtsp_url が正しいか probe.py で再確認。カメラのIPが変わっていないか |
| 「Driveの準備に失敗 403」 | GASで setup() を再実行して権限を許可 |
| 送信失敗が続く | ネット回線を確認。PCにたまった分は復旧後に自動で送られます |
| 音声で警告が出る／録画が止まる | config.json の record_audio を false に |

> recorder.py と sdcopy.py は共通部品 `driveup.py` を使います。同じフォルダに置いてください。
