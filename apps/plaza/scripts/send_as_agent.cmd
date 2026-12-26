@echo off
setlocal
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 18 or higher is required: https://nodejs.org/
  exit /b 1
)
node "%~dp0send_as_agent.mjs" %*
exit /b %ERRORLEVEL%
