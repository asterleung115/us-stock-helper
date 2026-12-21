@echo off
chcp 65001 >nul
set PYTHONIOENCODING=utf-8
cd /d "%~dp0"
if /i "%~1"=="/log" (
  echo ===== %date% %time% ===== >> run.log
  py -3 futu_trade.py >> run.log 2>&1
) else (
  py -3 futu_trade.py
  pause
)
