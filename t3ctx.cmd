@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\t3ctx.ps1" %*
exit /b %ERRORLEVEL%
