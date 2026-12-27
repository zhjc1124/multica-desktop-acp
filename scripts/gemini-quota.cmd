@echo off
chcp 65001 >nul
setlocal
node "%~dp0..\harness\gemini-quota.mjs" %*
exit /b %ERRORLEVEL%
