@echo off
setlocal
for %%I in ("%~dp0..") do set "AGENT_ROOT=%%~fI"
node "%AGENT_ROOT%\harness\acp-runtime.mjs" --driver gemini --context-delta %*
exit /b %errorlevel%
