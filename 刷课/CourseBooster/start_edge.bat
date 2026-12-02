@echo off
chcp 65001 >nul
setlocal
set "EDGE_EXE=C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
set "EXT_DIR=%~dp0"
if "%EXT_DIR:~-1%"=="\" set "EXT_DIR=%EXT_DIR:~0,-1%"
set "PROFILE_DIR=%LOCALAPPDATA%\CourseBooster-Edge-Profile"

if not exist "%EDGE_EXE%" (
  echo [CourseBooster] Edge not found: "%EDGE_EXE%"
  pause
  exit /b 1
)

if not exist "%PROFILE_DIR%" mkdir "%PROFILE_DIR%"

start "" "%EDGE_EXE%" --load-extension="%EXT_DIR%" --user-data-dir="%PROFILE_DIR%" --no-first-run --no-default-browser-check
