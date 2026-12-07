@echo off
setlocal
cd /d "%~dp0daemon"
if "%PYTHONUTF8%"=="" set PYTHONUTF8=1
python -m insights %*
