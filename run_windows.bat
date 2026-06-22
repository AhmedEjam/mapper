@echo off
echo Starting Directory Tools App...

:: Check if python is in PATH
python --version >nul 2>&1
if %errorlevel% neq 0 (
    echo Error: Python is not installed or not in PATH.
    echo Please install Python and try again.
    pause
    exit /b
)

python DirectoryToolsApp.py
if %errorlevel% neq 0 (
    echo.
    echo The application exited with an error.
    pause
)
