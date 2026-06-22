import os
import shutil
import argparse

def gather_files(src_dir, dest_dir, dry_run=False):
    """
    Recursively finds all files in src_dir and copies them to dest_dir,
    flattening the directory structure.
    """
    # Create destination directory if it doesn't exist
    if not dry_run and not os.path.exists(dest_dir):
        os.makedirs(dest_dir)
        print(f"Created new directory: {dest_dir}")

    abs_dest = os.path.abspath(dest_dir)
    copied_count = 0
    skipped_count = 0
    error_count = 0

    for root, dirs, files in os.walk(src_dir):
        # Prune hidden directories in-place so os.walk skips them
        dirs[:] = [d for d in dirs if not d.startswith('.')]
        
        # Skip the destination directory if it happens to be inside the source directory
        abs_root = os.path.abspath(root)
        if abs_root == abs_dest or abs_root.startswith(abs_dest + os.sep):
            continue

        for file in files:
            # Skip hidden files like .DS_Store
            if file.startswith('.'):
                skipped_count += 1
                continue
                
            src_file_path = os.path.join(root, file)
            dest_file_path = os.path.join(dest_dir, file)
            
            # Handle filename collisions (if two files have the same name)
            # by appending a number to the end of the filename
            base, extension = os.path.splitext(file)
            counter = 1
            # Note: in a dry run, if we are copying identical files, we won't properly
            # detect collisions unless we track dry-run state, but checking os.path.exists
            # is close enough for a basic preview.
            while os.path.exists(dest_file_path):
                dest_file_path = os.path.join(dest_dir, f"{base}_{counter}{extension}")
                counter += 1
                
            try:
                if not dry_run:
                    shutil.copy2(src_file_path, dest_file_path)
                print(f"{'[DRY RUN] ' if dry_run else ''}Copied: {file} -> {dest_file_path}")
                copied_count += 1
            except Exception as e:
                print(f"Error copying {file}: {e}")
                error_count += 1
                
    print("-" * 40)
    print(f"Summary: {copied_count} files copied, {skipped_count} files skipped, {error_count} errors.")

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description="Gather all files from a parent directory into a single directory.")
    parser.add_argument("source", help="The parent directory to copy files from")
    parser.add_argument("destination", help="The target directory to copy files into")
    parser.add_argument("--dry-run", action="store_true", help="Log proposed actions without executing them")
    args = parser.parse_args()
    
    gather_files(args.source, args.destination, dry_run=args.dry_run)
