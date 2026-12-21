@echo off
cd /d "%~dp0"
rem Runs Monday to Friday at 23:00 Hong Kong time (US market is open in both summer and winter time)
schtasks /Create /F /TN "US-Stock-Paper-Trader" /SC WEEKLY /D MON,TUE,WED,THU,FRI /ST 23:00 /TR "\"%~dp0run-futu.bat\" /log"
echo.
echo Scheduled: Mon-Fri 23:00. To remove it, delete "US-Stock-Paper-Trader" in Task Scheduler.
pause
