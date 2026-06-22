#!/bin/bash

# Navigate to the directory where the script is located
cd "$(dirname "$0")"

echo "Starting Directory Tools App..."

# Try to use python3, fallback to python if python3 is not found
if command -v python3 &>/dev/null; then
    PYTHON_EXEC="python3"
elif command -v python &>/dev/null; then
    PYTHON_EXEC="python"
else
    echo "Error: Python is not installed or not in your PATH."
    echo "Please install Python (e.g., sudo apt install python3 python3-tk) and try again."
    read -p "Press Enter to exit..."
    exit 1
fi

$PYTHON_EXEC DirectoryToolsApp.py

if [ $? -ne 0 ]; then
    echo ""
    echo "The application exited with an error."
    read -p "Press Enter to exit..."
fi
