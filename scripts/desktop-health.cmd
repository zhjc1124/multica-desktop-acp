@echo off
chcp 65001 >nul
setlocal
node "%~dp0..\harness\desktop-health.mjs" %*
exit /b %ERRORLEVEL%
