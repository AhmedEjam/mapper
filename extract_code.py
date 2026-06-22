import os
import argparse

# The default file extensions we want to extract
DEFAULT_CODE_EXTENSIONS = {
    '.java', '.kt', '.py', '.swift', 
    '.js', '.jsx', '.ts', '.tsx', 
    '.cpp', '.c', '.h', '.cs', '.html', '.css'
}

DEFAULT_SKIP_DIRS = {'node_modules', 'build', '__pycache__', '.git', 'dist'}

def extract_code(src_dir, output_file, extensions, skip_dirs, mode='w'):
    extracted_count = 0
    failed_count = 0
    
    # We will buffer the contents so we only create the output file if we find matching files
    buffer = []
    
    # Walk through the directory
    for root, dirs, files in os.walk(src_dir):
        # Prune hidden directories and specified skip_dirs in-place
        dirs[:] = [d for d in dirs if not d.startswith('.') and d not in skip_dirs]
        
        for file in files:
            # Skip hidden files
            if file.startswith('.'):
                continue
                
            # Get the file extension
            ext = os.path.splitext(file)[1].lower()
            
            # Check if it's a code file
            if ext in extensions:
                file_path = os.path.join(root, file)
                
                # Write a highly visible header for this file
                header = f"\n{'='*80}\nSOURCE FILE: {file_path}\n{'='*80}\n\n"
                
                # Read the code and write it to the master file
                try:
                    with open(file_path, 'r', encoding='utf-8') as infile:
                        content = infile.read()
                    
                    buffer.append(header + content + "\n")
                    print(f"Extracted: {file_path}")
                    extracted_count += 1
                except Exception as e:
                    print(f"Failed to read {file_path}: {e}")
                    failed_count += 1

    if extracted_count > 0:
        try:
            with open(output_file, mode, encoding='utf-8') as outfile:
                for chunk in buffer:
                    outfile.write(chunk)
            print(f"\nExtraction complete! Saved {extracted_count} files to {output_file}")
            if failed_count > 0:
                print(f"({failed_count} files failed to read)")
        except Exception as e:
            print(f"\nError writing to output file {output_file}: {e}")
    else:
        print("\nNo matching files found. Output file was not created/modified.")

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description="Extract multiple code files into a single text file.")
    parser.add_argument("source", help="The parent directory containing the code files")
    parser.add_argument("output", help="The output text file (e.g. all_code.txt)")
    
    parser.add_argument("--extensions", nargs='+', default=list(DEFAULT_CODE_EXTENSIONS),
                        help="List of file extensions to include (e.g. --extensions .py .js)")
    parser.add_argument("--skip-dirs", nargs='+', default=list(DEFAULT_SKIP_DIRS),
                        help="List of directory names to skip (e.g. --skip-dirs build node_modules)")
    parser.add_argument("--append", action="store_true", help="Append to the output file instead of overwriting")
    
    args = parser.parse_args()
    
    # Ensure extensions have a leading dot
    exts = set()
    for ext in args.extensions:
        if not ext.startswith('.'):
            ext = '.' + ext
        exts.add(ext.lower())
        
    skips = set(args.skip_dirs)
    mode = 'a' if args.append else 'w'
    
    extract_code(args.source, args.output, exts, skips, mode)
