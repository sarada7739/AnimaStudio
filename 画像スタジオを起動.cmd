@echo off
setlocal
set "ANIMA_LOCAL_MODELS_ONLY=1"
cd /d "%~dp0" || exit /b 1
if not exist "ComfyUI_windows_portable\python_embeded\python.exe" (
    echo Please run Setup.cmd first.
    pause
    exit /b 1
)
"ComfyUI_windows_portable\python_embeded\python.exe" -s -B -X utf8 "scripts\studio.py"
if errorlevel 1 (
    pause
    exit /b 1
)
