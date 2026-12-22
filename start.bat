@echo off
setlocal
cd /d "%~dp0" || exit /b 1

title Hiero Zero - Local Agent Workbench
where node >nul 2>nul
if errorlevel 1 (
  >&2 echo   ERROR: Node.js 22 or newer is required: https://nodejs.org/
  exit /b 1
)
node -e "if (!(Number(process.versions.node.split('.')[0]) >= 22)) { console.error('Node.js 22 or newer is required.'); process.exit(1); }"
if errorlevel 1 exit /b 1

node start-banner.mjs
if errorlevel 1 exit /b %errorlevel%
echo(    01  [....]  CHECK     Node.js and npm
where npm.cmd >nul 2>nul
if errorlevel 1 (
  >&2 echo   ERROR: npm.cmd was not found on PATH. Install Node.js with npm.
  exit /b 1
)

echo(    02  [#...]  PREPARE   Locked dependencies
if not exist "node_modules\.bin\tsc.cmd" (
  echo                           Installing runtime dependencies...
  call npm.cmd ci
  if errorlevel 1 exit /b 1
)
if not exist "frontend\node_modules\.bin\vite.cmd" (
  echo                           Installing workbench dependencies...
  call npm.cmd ci --prefix frontend
  if errorlevel 1 exit /b 1
)
echo(    03  [##..]  BUILD     Runtime and workbench
node start-build.mjs
if errorlevel 1 exit /b %errorlevel%

echo(    04  [###.]  LAUNCH    Local workbench
echo(
echo(    OPEN / Hiero UI                  STOP / Ctrl+C
echo(
node dist\src\server.js --open %*
exit /b %errorlevel%
