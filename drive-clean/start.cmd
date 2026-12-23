@echo off
rem Spare way in for PCs where .wsf files are blocked. Hands node off hidden and leaves at once.
set "DC_SERVER=%~dp0server.mjs"
set "DC_NODE=node"
if exist "%~dp0..\runtime\node.exe" set "DC_NODE=%~dp0..\runtime\node.exe"
start "" /b powershell -NoProfile -NonInteractive -WindowStyle Hidden -Command "Start-Process -FilePath $env:DC_NODE -ArgumentList ([char]34 + $env:DC_SERVER + [char]34) -WindowStyle Hidden"
exit /b 0
