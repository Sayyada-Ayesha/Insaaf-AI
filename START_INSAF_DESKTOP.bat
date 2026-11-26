@echo off
setlocal
TITLE Insaaf AI - Offline Windows Desktop

cd /d "%~dp0"
set "ELECTRON_RUN_AS_NODE="

if not exist node_modules\electron\dist\electron.exe (
    echo [ERROR] Electron desktop binary is missing. Run "npm install" and ensure electron postinstall completes.
    pause
    exit /b 1
)

if not exist dist\index.html (
    echo [INFO] Building frontend bundle (dist)...
    call npm run build
    if errorlevel 1 (
        echo [ERROR] Frontend build failed.
        pause
        exit /b 1
    )
)

echo Launching Insaaf AI Offline Desktop...
call npm run desktop:start

