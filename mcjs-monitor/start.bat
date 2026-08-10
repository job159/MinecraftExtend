@echo off
chcp 65001 >nul
title mcjs monitor
cd /d "%~dp0"

REM This PC sets SSLKEYLOGFILE to a path that does not exist, which makes
REM Python's TLS blow up on any https/wss call. Clear it for this window only.
set "SSLKEYLOGFILE="
set "PYTHONIOENCODING=utf-8"
set "PYTHONUTF8=1"

echo ============================================
echo   mcjs / Eaglercraft server monitor
echo ============================================
echo.

set "PY="
where py >nul 2>nul && set "PY=py"
if not defined PY (
  where python >nul 2>nul && set "PY=python"
)
if not defined PY (
  echo [ERROR] Python not found.
  echo         Install from https://www.python.org/downloads/
  echo         and tick "Add Python to PATH".
  pause
  exit /b 1
)

echo Using Python: %PY%
echo Installing/updating packages...
%PY% -m pip install --disable-pip-version-check -q -r requirements.txt
%PY% -m pip install --disable-pip-version-check -q winotify >nul 2>nul

echo.
echo Starting monitor... close this window to stop.
echo.
%PY% monitor.py

pause
