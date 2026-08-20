@echo off
REM Stop the Audit Tool local server and free port 8091.
set "FOUND="
for /f "tokens=5" %%a in ('netstat -aon ^| findstr ":8091 " ^| findstr "LISTENING"') do (
    taskkill /F /PID %%a >nul 2>&1
    set "FOUND=1"
)
if defined FOUND (
    echo Stopped audit-tool and freed port 8091.
) else (
    echo Nothing was listening on port 8091.
)
