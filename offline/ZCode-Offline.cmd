@echo off
setlocal DisableDelayedExpansion
"%~dp0runtime\node.exe" "%~dp0scripts\zcode-offline.mjs" --interactive
if errorlevel 1 (
  pause
  exit /b 1
)
exit /b 0
