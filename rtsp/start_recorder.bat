@echo off
chcp 65001 > nul
title ieGeek 常時録画
cd /d "%~dp0"
:loop
python recorder.py
echo.
echo 録画プログラムが終了しました。30秒後に再起動します（やめるときはこの窓を閉じる）
timeout /t 30
goto loop
