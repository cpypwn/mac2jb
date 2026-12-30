@echo off
rem ShareBridge server: double-click to start.
cd /d "%~dp0"
where py >nul 2>nul
if %errorlevel%==0 (
    py -3 relay_server.py
    goto end
)
where python >nul 2>nul
if %errorlevel%==0 (
    python relay_server.py
    goto end
)
echo Python 3 is needed: get it from https://www.python.org/downloads/
echo (tick "Add python.exe to PATH" when installing), then start this again.
:end
pause
