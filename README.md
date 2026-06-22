# Directory Tools App

A unified file management utility designed to help you manage local directories, bypass browser file-system restrictions, and easily copy or extract code snippets across different OSes.

## Features
- **Visual Directory Mapper**: View your folder structures in an intuitive tree format.
- **Granular Toggling**: Selectively include or exclude individual files or entire folders.
- **Quick Select by Extension**: Automatically select files matching specific extensions (e.g. `.py`, `.js`).
- **Copy Files**: Copy the selected files into a single destination. Optionally flatten the directory structure.
- **Extract Code**: Read the contents of selected code files and merge them into a single massive text file.

---

## Installation & Requirements

The application runs natively in Python and uses `tkinter` for the Graphical User Interface. Standard Python installations usually include `tkinter` out of the box, but depending on your OS, you might need to install it.

### Windows
1. **Install Python**: Download and run the installer from the [official Python website](https://www.python.org/downloads/windows/).
2. **Important**: During installation, make sure to check the box that says **"Add Python to PATH"**.
3. `tkinter` is included by default. No further action needed.

### macOS
1. **Install Python**: macOS comes with a system Python, but it's recommended to install the latest official release.
2. Download the installer from the [official Python website](https://www.python.org/downloads/macos/) or use Homebrew:
   ```bash
   brew install python
   ```
3. If using Homebrew and `tkinter` is missing, you can install it specifically:
   ```bash
   brew install python-tk
   ```

### Linux (Ubuntu/Debian)
1. **Install Python**:
   ```bash
   sudo apt update
   sudo apt install python3
   ```
2. **Install Tkinter**: Linux distributions often decouple `tkinter` from the main python package. You must install it manually:
   ```bash
   sudo apt install python3-tk
   ```

---

## How to Run

Executable runner scripts have been provided for your convenience.

### Windows
Double-click `run_windows.bat`.

### macOS
Double-click `run_mac.command`.
*(Note: If you get a permission error, open a terminal and run `chmod +x run_mac.command` in this directory to make it executable).*

### Linux
Double-click `run_linux.sh` or run it from the terminal:
```bash
./run_linux.sh
```

*(Note: If you get a permission error, open a terminal and run `chmod +x run_linux.sh` in this directory to make it executable).*
