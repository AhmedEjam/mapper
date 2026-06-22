import os
import shutil
import tkinter as tk
from tkinter import ttk, filedialog, messagebox
import json
import re
import threading
import queue
import time

KNOWN_CODE_EXTS = {
    '.java', '.kt', '.py', '.swift', 
    '.js', '.jsx', '.ts', '.tsx', 
    '.cpp', '.c', '.h', '.cs', '.html', '.css',
    '.rb', '.go', '.rs', '.php', '.sh'
}

CHECK_ON = "[✓]"
CHECK_OFF = "[ ]"

class UnifiedDirectoryToolsApp(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title("Unified Directory Tools")
        self.geometry("1000x800")

        self.item_paths = {} # item_id -> absolute path
        self.item_is_dir = {} # item_id -> boolean
        self.item_states = {} # item_id -> boolean (True=checked)
        self.ext_vars = {} # extension -> tk.BooleanVar
        self.found_extensions = set()
        self.ext_to_items = {} # extension -> list of item_ids
        
        self.tree_build_stack = []
        
        self.create_widgets()

    def create_widgets(self):
        # Menu Bar for Save/Load Profile
        menubar = tk.Menu(self)
        self.config(menu=menubar)
        
        file_menu = tk.Menu(menubar, tearoff=0)
        menubar.add_cascade(label="File", menu=file_menu)
        file_menu.add_command(label="Save Profile", command=self.save_profile)
        file_menu.add_command(label="Load Profile", command=self.load_profile)

        # Add a nice header
        header = ttk.Label(self, text="Directory Mapper & Code Extractor", font=("Helvetica", 18, "bold"))
        header.pack(pady=(15, 5))

        # Top Frame: Paths & Action
        top_frame = ttk.LabelFrame(self, text="Configuration", padding=10)
        top_frame.pack(fill='x', padx=15, pady=10)

        # Source
        ttk.Label(top_frame, text="Source Directory:").grid(row=0, column=0, sticky='w', padx=5, pady=5)
        self.src_var = tk.StringVar()
        ttk.Entry(top_frame, textvariable=self.src_var, width=50).grid(row=0, column=1, padx=5, pady=5)
        ttk.Button(top_frame, text="Browse...", command=self.browse_source).grid(row=0, column=2, padx=5, pady=5)

        # Action Selector
        ttk.Label(top_frame, text="Action:").grid(row=1, column=0, sticky='w', padx=5, pady=5)
        self.action_var = tk.StringVar(value="copy")
        action_frame = ttk.Frame(top_frame)
        action_frame.grid(row=1, column=1, sticky='w', padx=5, pady=5)
        ttk.Radiobutton(action_frame, text="Copy Files", variable=self.action_var, value="copy", command=self.on_action_change).pack(side='left', padx=5)
        ttk.Radiobutton(action_frame, text="Extract Code", variable=self.action_var, value="extract", command=self.on_action_change).pack(side='left', padx=5)

        # Destination
        self.dest_label_var = tk.StringVar(value="Destination Directory:")
        ttk.Label(top_frame, textvariable=self.dest_label_var).grid(row=2, column=0, sticky='w', padx=5, pady=5)
        self.dest_var = tk.StringVar()
        ttk.Entry(top_frame, textvariable=self.dest_var, width=50).grid(row=2, column=1, padx=5, pady=5)
        self.dest_btn = ttk.Button(top_frame, text="Browse...", command=self.browse_dest)
        self.dest_btn.grid(row=2, column=2, padx=5, pady=5)

        # Middle Frame: Filter & Tree
        mid_frame = ttk.PanedWindow(self, orient=tk.HORIZONTAL)
        mid_frame.pack(fill='both', expand=True, padx=15, pady=5)

        # Left side: Extensions filter
        left_panel = ttk.Frame(mid_frame)
        mid_frame.add(left_panel, weight=1)

        # Global selection buttons
        sel_frame = ttk.Frame(left_panel)
        sel_frame.pack(fill='x', padx=5, pady=5)
        ttk.Button(sel_frame, text="Select All", command=lambda: self.toggle_all(True)).pack(side='left', expand=True, fill='x', padx=2)
        ttk.Button(sel_frame, text="Deselect All", command=lambda: self.toggle_all(False)).pack(side='left', expand=True, fill='x', padx=2)

        self.filter_frame = ttk.LabelFrame(left_panel, text="Found Extensions")
        self.filter_frame.pack(fill='both', expand=True, padx=5, pady=5)
        
        # Advanced Filters
        adv_frame = ttk.LabelFrame(left_panel, text="Advanced Filters")
        adv_frame.pack(fill='x', expand=False, padx=5, pady=5)
        
        ttk.Label(adv_frame, text="Regex Ignore Pattern:").grid(row=0, column=0, sticky='w', padx=5, pady=2)
        self.regex_var = tk.StringVar(value=r"(\.git|\.gradle|build|node_modules|\.idea|out|bin|obj)/")
        ttk.Entry(adv_frame, textvariable=self.regex_var).grid(row=0, column=1, sticky='ew', padx=5, pady=2)
        
        ttk.Label(adv_frame, text="Max File Size (MB):").grid(row=1, column=0, sticky='w', padx=5, pady=2)
        self.size_var = tk.StringVar()
        ttk.Entry(adv_frame, textvariable=self.size_var).grid(row=1, column=1, sticky='ew', padx=5, pady=2)
        adv_frame.columnconfigure(1, weight=1)

        # Right side: Treeview and Log
        tree_log_frame = ttk.Frame(mid_frame)
        mid_frame.add(tree_log_frame, weight=3)
        
        # Tree
        tree_frame = ttk.Frame(tree_log_frame)
        tree_frame.pack(side='top', fill='both', expand=True)

        self.tree = ttk.Treeview(tree_frame, selectmode='browse')
        self.tree.pack(side='left', fill='both', expand=True)
        
        yscroll = ttk.Scrollbar(tree_frame, command=self.tree.yview)
        yscroll.pack(side='right', fill='y')
        self.tree.configure(yscrollcommand=yscroll.set)

        self.tree.heading("#0", text="Directory Structure", anchor='w')
        self.tree.bind("<<TreeviewSelect>>", self.on_tree_select)
        
        # Log Panel
        log_frame = ttk.LabelFrame(tree_log_frame, text="Execution Log")
        log_frame.pack(side='bottom', fill='x', expand=False, pady=(5, 0))
        
        self.log_text = tk.Text(log_frame, height=6, state='disabled', font=("Consolas", 11))
        self.log_text.pack(side='left', fill='both', expand=True, padx=2, pady=2)
        log_scroll = ttk.Scrollbar(log_frame, command=self.log_text.yview)
        log_scroll.pack(side='right', fill='y')
        self.log_text.configure(yscrollcommand=log_scroll.set)

        # Bottom Frame: Options & Execution
        sep = ttk.Separator(self, orient='horizontal')
        sep.pack(fill='x', padx=15, pady=5)

        bot_frame = ttk.Frame(self)
        bot_frame.pack(fill='x', padx=15, pady=(5, 15))

        self.flatten_var = tk.BooleanVar(value=False)
        self.flatten_cb = ttk.Checkbutton(bot_frame, text="Flatten directory structure (Only for Copy)", variable=self.flatten_var)
        self.flatten_cb.pack(side='left', padx=5)

        style = ttk.Style()
        style.configure("Execute.TButton", font=("Helvetica", 12, "bold"))
        self.exec_btn = ttk.Button(bot_frame, text="Execute Action", style="Execute.TButton", command=self.execute_action, width=20)
        self.exec_btn.pack(side='right', padx=5)
        
        self.status_var = tk.StringVar(value="Ready.")
        ttk.Label(bot_frame, textvariable=self.status_var).pack(side='right', padx=5)
        
        self.progress = ttk.Progressbar(bot_frame, orient='horizontal', mode='determinate')
        self.progress.pack(side='right', fill='x', expand=True, padx=15)

    def log_msg(self, msg):
        self.log_text.configure(state='normal')
        self.log_text.insert('end', msg + "\n")
        self.log_text.see('end')
        self.log_text.configure(state='disabled')

    def save_profile(self):
        filepath = filedialog.asksaveasfilename(defaultextension=".json", filetypes=[("JSON files", "*.json")])
        if not filepath:
            return
            
        selected_paths = []
        for item_id, state in self.item_states.items():
            if state:
                selected_paths.append(self.item_paths[item_id])

        data = {
            "src": self.src_var.get(),
            "dest": self.dest_var.get(),
            "action": self.action_var.get(),
            "flatten": self.flatten_var.get(),
            "regex": self.regex_var.get(),
            "max_size": self.size_var.get(),
            "selected_paths": selected_paths
        }
        try:
            with open(filepath, 'w') as f:
                json.dump(data, f)
            self.log_msg("Profile saved successfully.")
        except Exception as e:
            messagebox.showerror("Error", f"Failed to save profile: {e}")

    def load_profile(self):
        filepath = filedialog.askopenfilename(filetypes=[("JSON files", "*.json")])
        if not filepath:
            return
            
        try:
            with open(filepath, 'r') as f:
                data = json.load(f)
                
            self.src_var.set(data.get("src", ""))
            self.action_var.set(data.get("action", "copy"))
            self.flatten_var.set(data.get("flatten", False))
            self.regex_var.set(data.get("regex", ""))
            self.size_var.set(data.get("max_size", ""))
            
            self.on_action_change()
            # Set dest AFTER action change so it doesn't get cleared
            self.dest_var.set(data.get("dest", ""))
            
            src = self.src_var.get()
            if src and os.path.exists(src):
                # Triggering populate tree. This is async now, so restoring paths is tricky
                # We need to save selected_paths and restore them after populate finishes.
                self.populate_tree(src, restore_paths=data.get("selected_paths", []))
                
            self.log_msg("Profile loaded successfully.")
        except Exception as e:
            messagebox.showerror("Error", f"Failed to load profile: {e}")

    def on_action_change(self):
        if self.action_var.get() == "copy":
            self.dest_label_var.set("Destination Directory:")
            self.flatten_cb.state(['!disabled'])
        else:
            self.dest_label_var.set("Output Text File:")
            self.flatten_cb.state(['disabled'])
        self.dest_var.set("") # Clear destination when switching

    def browse_source(self):
        dir_path = filedialog.askdirectory()
        if dir_path:
            self.src_var.set(dir_path)
            self.populate_tree(dir_path)

    def browse_dest(self):
        if self.action_var.get() == "copy":
            dir_path = filedialog.askdirectory()
            if dir_path:
                self.dest_var.set(dir_path)
        else:
            file_path = filedialog.asksaveasfilename(defaultextension=".txt", filetypes=[("Text files", "*.txt"), ("All files", "*.*")])
            if file_path:
                self.dest_var.set(file_path)

    def populate_tree(self, path, restore_paths=None):
        # Clear existing tree
        self.tree.delete(*self.tree.get_children())
        self.item_paths.clear()
        self.item_is_dir.clear()
        self.item_states.clear()
        self.found_extensions.clear()
        self.ext_to_items.clear()
        self.restore_paths = set(restore_paths) if restore_paths else None

        root_id = self.insert_file_node("", path, True, is_root=True)
        self.tree.item(root_id, open=True)
        
        self.tree_build_stack = [(root_id, path)]
        self.status_var.set("Scanning directory...")
        self.exec_btn.state(['disabled'])
        self.log_msg(f"Scanning directory: {path}")
        self.after(10, self._process_tree_stack)

    def _process_tree_stack(self):
        start_time = time.time()
        # Process entries for a max of ~50ms to keep UI responsive
        while self.tree_build_stack and time.time() - start_time < 0.05:
            parent_id, current_path = self.tree_build_stack.pop()
            try:
                entries = sorted(os.listdir(current_path))
                for sub in entries:
                    if not sub.startswith('.'):
                        sub_path = os.path.join(current_path, sub)
                        is_dir = os.path.isdir(sub_path)
                        child_id = self.insert_file_node(parent_id, sub_path, is_dir)
                        if is_dir:
                            self.tree_build_stack.append((child_id, sub_path))
            except PermissionError:
                pass
                
        if self.tree_build_stack:
            self.after(10, self._process_tree_stack)
        else:
            self.status_var.set("Ready.")
            self.exec_btn.state(['!disabled'])
            self.build_filter_frame()
            
            # If we are restoring from a profile
            if self.restore_paths:
                for item_id, path in self.item_paths.items():
                    if path in self.restore_paths:
                        self.item_states[item_id] = True
                        text = self.tree.item(item_id, "text")
                        new_text = f"{CHECK_ON} {text.replace(CHECK_ON, '').replace(CHECK_OFF, '').strip()}"
                        self.tree.item(item_id, text=new_text)
                self.restore_paths = None

    def insert_file_node(self, parent, path, is_dir, is_root=False):
        name = os.path.basename(path) if not is_root else path
        text = f"{CHECK_OFF} {name}"
        
        item_id = self.tree.insert(parent, 'end', text=text, open=False)
        self.item_paths[item_id] = path
        self.item_is_dir[item_id] = is_dir
        self.item_states[item_id] = False

        if not is_dir:
            ext = os.path.splitext(name)[1].lower()
            if ext:
                self.found_extensions.add(ext)
                if ext not in self.ext_to_items:
                    self.ext_to_items[ext] = []
                self.ext_to_items[ext].append(item_id)
                
        return item_id

    def build_filter_frame(self):
        for widget in self.filter_frame.winfo_children():
            widget.destroy()
        
        self.ext_vars.clear()
        
        code_exts = sorted([ext for ext in self.found_extensions if ext in KNOWN_CODE_EXTS])
        non_code_exts = sorted([ext for ext in self.found_extensions if ext not in KNOWN_CODE_EXTS])

        btn_frame1 = ttk.Frame(self.filter_frame)
        btn_frame1.pack(fill='x', padx=5, pady=2)
        ttk.Button(btn_frame1, text="All Code", command=lambda: self.toggle_exts(code_exts, True)).pack(side='left', expand=True, fill='x', padx=1)
        ttk.Button(btn_frame1, text="No Code", command=lambda: self.toggle_exts(code_exts, False)).pack(side='left', expand=True, fill='x', padx=1)

        btn_frame2 = ttk.Frame(self.filter_frame)
        btn_frame2.pack(fill='x', padx=5, pady=2)
        ttk.Button(btn_frame2, text="All Non-Code", command=lambda: self.toggle_exts(non_code_exts, True)).pack(side='left', expand=True, fill='x', padx=1)
        ttk.Button(btn_frame2, text="No Non-Code", command=lambda: self.toggle_exts(non_code_exts, False)).pack(side='left', expand=True, fill='x', padx=1)

        lists_frame = ttk.Frame(self.filter_frame)
        lists_frame.pack(fill='both', expand=True, padx=5, pady=5)
        
        code_frame = ttk.LabelFrame(lists_frame, text="Code Files")
        code_frame.pack(side='left', fill='both', expand=True, padx=2)
        
        noncode_frame = ttk.LabelFrame(lists_frame, text="Non-Code Files")
        noncode_frame.pack(side='left', fill='both', expand=True, padx=2)

        def populate_grid(parent, exts):
            row, col = 0, 0
            for ext in exts:
                var = tk.BooleanVar(value=False)
                self.ext_vars[ext] = var
                cb = ttk.Checkbutton(parent, text=ext, variable=var, command=lambda e=ext, v=var: self.on_ext_toggle(e, v.get()))
                cb.grid(row=row, column=col, sticky='w', padx=5, pady=2)
                col += 1
                if col > 1:
                    col = 0
                    row += 1

        populate_grid(code_frame, code_exts)
        populate_grid(noncode_frame, non_code_exts)

    def toggle_exts(self, exts, state):
        for ext in exts:
            if ext in self.ext_vars:
                self.ext_vars[ext].set(state)
                self.on_ext_toggle(ext, state)

    def toggle_all(self, state):
        for item_id in self.item_states:
            self.item_states[item_id] = state
            text = self.tree.item(item_id, "text")
            new_text = f"{CHECK_ON if state else CHECK_OFF} {text.replace(CHECK_ON, '').replace(CHECK_OFF, '').strip()}"
            self.tree.item(item_id, text=new_text)

    def on_tree_select(self, event):
        selection = self.tree.selection()
        if not selection:
            return
            
        item_id = selection[0]
        new_state = not self.item_states[item_id]
        self.set_node_state(item_id, new_state)
        self.tree.selection_remove(item_id)

    def set_node_state(self, item_id, state):
        self.item_states[item_id] = state
        text = self.tree.item(item_id, "text")
        new_text = f"{CHECK_ON if state else CHECK_OFF} {text.replace(CHECK_ON, '').replace(CHECK_OFF, '').strip()}"
        self.tree.item(item_id, text=new_text)

        # Recursively apply to children (this is still fast enough for UI interaction)
        for child in self.tree.get_children(item_id):
            self.set_node_state(child, state)

    def on_ext_toggle(self, ext, state):
        # Using index for O(matches) updates
        items = self.ext_to_items.get(ext, [])
        for item_id in items:
            self.item_states[item_id] = state
            text = self.tree.item(item_id, "text")
            new_text = f"{CHECK_ON if state else CHECK_OFF} {text.replace(CHECK_ON, '').replace(CHECK_OFF, '').strip()}"
            self.tree.item(item_id, text=new_text)

    def get_selected_files(self):
        selected_files = []
        ignore_pattern = self.regex_var.get().strip()
        regex_compiled = None
        if ignore_pattern:
            try:
                regex_compiled = re.compile(ignore_pattern)
            except Exception as e:
                messagebox.showerror("Regex Error", f"Invalid regex pattern:\n{e}")
                return None
                
        max_size_mb = -1
        try:
            if self.size_var.get().strip():
                max_size_mb = float(self.size_var.get().strip())
        except ValueError:
            messagebox.showerror("Size Error", "Max file size must be a valid number.")
            return None

        for item_id, state in self.item_states.items():
            if state and not self.item_is_dir[item_id]:
                path = self.item_paths[item_id]
                
                # Filter by Regex
                if regex_compiled and regex_compiled.search(path):
                    continue
                # Filter by Size
                elif max_size_mb > 0 and os.path.exists(path):
                    size_mb = os.path.getsize(path) / (1024 * 1024)
                    if size_mb <= max_size_mb:
                        selected_files.append(path)
                else:
                    selected_files.append(path)
            
        return selected_files

    def execute_action(self):
        src = self.src_var.get()
        dest = self.dest_var.get()
        action = self.action_var.get()

        if not src or not dest:
            messagebox.showwarning("Input Required", "Please select source and destination paths.")
            return

        selected_files = self.get_selected_files()
        if selected_files is None:
            return 
            
        if not selected_files:
            messagebox.showwarning("No Files", "No files selected (or all files were filtered out).")
            return
            
        if not messagebox.askyesno("Confirm Action", f"You are about to {action} {len(selected_files)} files.\n\nProceed?"):
            return

        self.exec_btn.state(['disabled'])
        self.progress['maximum'] = len(selected_files)
        self.progress['value'] = 0
        self.status_var.set(f"Starting {action}...")
        self.log_msg(f"--- Starting {action.upper()} for {len(selected_files)} files ---")

        self.msg_queue = queue.Queue()
        
        thread = threading.Thread(target=self._run_action_thread, args=(action, src, dest, selected_files))
        thread.start()
        
        self.after(100, self._check_queue)
        
    def _check_queue(self):
        try:
            while True:
                msg_type, data = self.msg_queue.get_nowait()
                if msg_type == 'progress':
                    self.progress['value'] = data['count']
                    self.status_var.set(f"Processing... {data['count']}/{data['total']}")
                elif msg_type == 'log':
                    self.log_msg(data)
                elif msg_type == 'done':
                    self.exec_btn.state(['!disabled'])
                    self.status_var.set("Ready.")
                    self.progress['value'] = 0
                    self.log_msg(data['msg'])
                    messagebox.showinfo("Success", data['msg'])
                    return
                elif msg_type == 'error':
                    self.exec_btn.state(['!disabled'])
                    self.status_var.set("Ready.")
                    self.progress['value'] = 0
                    self.log_msg(data['msg'])
                    messagebox.showerror("Error", data['msg'])
                    return
        except queue.Empty:
            pass
        self.after(100, self._check_queue)
        
    def _run_action_thread(self, action, src, dest, files):
        try:
            if action == "copy":
                self.do_copy_thread(src, dest, files)
            else:
                self.do_extract_thread(dest, files)
        except Exception as e:
            self.msg_queue.put(('error', {'msg': f"An unexpected error occurred:\n{e}"}))

    def do_copy_thread(self, src, dest, files):
        if not os.path.exists(dest):
            os.makedirs(dest)
            
        flatten = self.flatten_var.get()
        total = len(files)
        abs_dest = os.path.abspath(dest) + os.sep

        for i, src_file in enumerate(files):
            # Skip if destination is inside source and we hit it
            if os.path.abspath(src_file).startswith(abs_dest):
                self.msg_queue.put(('progress', {'count': i + 1, 'total': total}))
                self.msg_queue.put(('log', f"Skipped (inside dest): {src_file}"))
                continue

            if flatten:
                filename = os.path.basename(src_file)
                dest_file_path = os.path.join(dest, filename)
                base, extension = os.path.splitext(filename)
                counter = 1
                while os.path.exists(dest_file_path):
                    dest_file_path = os.path.join(dest, f"{base}_{counter}{extension}")
                    counter += 1
            else:
                rel_path = os.path.relpath(src_file, src)
                dest_file_path = os.path.join(dest, rel_path)
                os.makedirs(os.path.dirname(dest_file_path), exist_ok=True)

            try:
                shutil.copy2(src_file, dest_file_path)
                # Too much logging for thousands of files can still be slow, log 1 in 50
                if (i + 1) % 50 == 0 or total < 100:
                    self.msg_queue.put(('log', f"Copied: {src_file}"))
            except Exception as e:
                self.msg_queue.put(('log', f"Error copying {src_file}: {e}"))
            
            if (i + 1) % 10 == 0 or i == total - 1:
                self.msg_queue.put(('progress', {'count': i + 1, 'total': total}))

        self.msg_queue.put(('done', {'msg': f"Successfully copied {total} files."}))

    def do_extract_thread(self, dest, files):
        total = len(files)
        with open(dest, 'w', encoding='utf-8') as outfile:
            for i, src_file in enumerate(files):
                try:
                    with open(src_file, 'r', encoding='utf-8') as infile:
                        content = infile.read()
                        
                    # If we reach here, reading was successful
                    outfile.write("\n" + "="*80 + "\n")
                    outfile.write(f"SOURCE FILE: {src_file}\n")
                    outfile.write("="*80 + "\n\n")
                    outfile.write(content)
                    outfile.write("\n")
                except UnicodeDecodeError:
                    self.msg_queue.put(('log', f"Skipped binary file: {src_file}"))
                except Exception as e:
                    outfile.write(f"\n// Failed to read {src_file}: {e}\n")
                    self.msg_queue.put(('log', f"Failed to read: {src_file}"))
                    
                if (i + 1) % 10 == 0 or i == total - 1:
                    self.msg_queue.put(('progress', {'count': i + 1, 'total': total}))
                    
        self.msg_queue.put(('done', {'msg': f"Successfully extracted code to {dest}."}))

if __name__ == "__main__":
    app = UnifiedDirectoryToolsApp()
    app.mainloop()
