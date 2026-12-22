@echo off
setlocal enabledelayedexpansion
set "SDK=C:\Users\uznpl\Downloads\REV\REV\need adding\snapshot_2026-05-27_12-11\pluginsdk"
set "VCVARS=C:\Program Files\Microsoft Visual Studio\18\Community\VC\Auxiliary\Build\vcvarsall.bat"
set "OUT64=C:\Users\uznpl\Downloads\REV\REV\REV\vendor\x64dbg-plugins\x64"
set "OUT32=C:\Users\uznpl\Downloads\REV\REV\REV\vendor\x64dbg-plugins\x32"
set "SNAP64=C:\Users\uznpl\Downloads\REV\REV\need adding\snapshot_2026-05-27_12-11\release\x64\plugins"
set "SNAP32=C:\Users\uznpl\Downloads\REV\REV\need adding\snapshot_2026-05-27_12-11\release\x32\plugins"

if not exist "%OUT64%" mkdir "%OUT64%"
if not exist "%OUT32%" mkdir "%OUT32%"
if not exist "%SNAP64%" mkdir "%SNAP64%"
if not exist "%SNAP32%" mkdir "%SNAP32%"

echo === Building RevBridge.dp64 ===
call "%VCVARS%" amd64
if errorlevel 1 exit /b 1
cl /nologo /O2 /MD /EHsc /LD "%~dp0RevBridge.cpp" /I "%SDK%" /Fe:"%OUT64%\RevBridge.dp64" /Fo:"%TEMP%\RevBridge_x64.obj" /link /LIBPATH:"%SDK%" /LIBPATH:"%SDK%\jansson" x64dbg.lib x64bridge.lib jansson_x64.lib ws2_32.lib
if errorlevel 1 exit /b 1
copy /Y "%OUT64%\RevBridge.dp64" "%SNAP64%\RevBridge.dp64" >nul

echo === Building RevBridge.dp32 ===
call "%VCVARS%" x86
if errorlevel 1 exit /b 1
cl /nologo /O2 /MD /EHsc /LD "%~dp0RevBridge.cpp" /I "%SDK%" /Fe:"%OUT32%\RevBridge.dp32" /Fo:"%TEMP%\RevBridge_x86.obj" /link /LIBPATH:"%SDK%" /LIBPATH:"%SDK%\jansson" x32dbg.lib x32bridge.lib jansson_x86.lib ws2_32.lib
if errorlevel 1 exit /b 1
copy /Y "%OUT32%\RevBridge.dp32" "%SNAP32%\RevBridge.dp32" >nul

echo === Build succeeded ===
