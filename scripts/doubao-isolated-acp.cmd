@echo off
setlocal
for %%I in ("%~dp0..") do set "AGENT_ROOT=%%~fI"
set "DOUBAO_ACP_DESKTOP=MulticaDoubao"
set "DOUBAO_ACP_DESKTOP_HELPER=%AGENT_ROOT%\desktop_isolation\win32.py"
if not defined DOUBAO_ACP_PYTHON set "DOUBAO_ACP_PYTHON=py.exe"
if defined DOUBAO_ACP_COMMAND (
  if not exist "%DOUBAO_ACP_COMMAND%" (
    echo Doubao ACP command not found: "%DOUBAO_ACP_COMMAND%" 1>&2
    exit /b 2
  )
  call "%DOUBAO_ACP_COMMAND%" %*
  exit /b %errorlevel%
)
node "%AGENT_ROOT%\harness\acp-runtime.mjs" --driver doubao --context-delta %*
exit /b %errorlevel%
