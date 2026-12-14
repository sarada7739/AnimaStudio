@echo off
setlocal
cd /d "%~dp0" || exit /b 1
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy RemoteSigned -File "scripts\setup_runtime.ps1"
set "rc=%errorlevel%"
if not "%rc%"=="0" echo Setup failed. Please see README.md.
pause
exit /b %rc%
