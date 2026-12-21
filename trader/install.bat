@echo off
cd /d "%~dp0"
echo Installing futu-api for Python...
py -3 -m pip install --upgrade -r requirements.txt
if not exist config.json (
  copy config.example.json config.json >nul
  echo Created config.json
)
echo.
echo Done. Next: start Futu OpenD and log in, then double-click run-futu.bat to do a test run.
pause
