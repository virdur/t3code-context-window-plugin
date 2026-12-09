@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0reapply.ps1" %*
exit /b %ERRORLEVEL%
