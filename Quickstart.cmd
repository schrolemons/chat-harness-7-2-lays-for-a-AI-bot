@echo off
setlocal
cd /d "%~dp0"
call npm run quickstart
if errorlevel 1 pause
