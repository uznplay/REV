@echo off
setlocal
cd /d "%~dp0"
call "%~dp0rev.cmd" start %*
