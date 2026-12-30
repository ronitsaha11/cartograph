//! Puts the built web interface (`desktop/dist-browser`) in the program, so a
//! copy of it runs on a machine with no checkout.
//!
//! Without a built interface the program still compiles, for its tests and for
//! work on the API; it then says so when a page is asked for.

use std::fmt::Write as _;
use std::path::{Path, PathBuf};

fn main() {
    let manifest = PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").expect("set by cargo"));
    let built = manifest.join("../../../desktop/dist-browser");
    println!("cargo:rerun-if-changed={}", built.display());

    let mut files = Vec::new();
    collect(&built, "", &mut files);
    files.sort();
    if files.is_empty() {
        println!(
            "cargo:warning=no web interface in this build: run `npm run build:browser` in \
             desktop/, then build again"
        );
    }
    let mut table = String::from("&[\n");
    for (name, path) in &files {
        // `include_bytes!` keeps the contents and not the path.
        writeln!(table, "    ({name:?}, include_bytes!({path:?})),").expect("writes");
    }
    table.push_str("]\n");
    let out = PathBuf::from(std::env::var_os("OUT_DIR").expect("set by cargo"));
    std::fs::write(out.join("interface.rs"), table).expect("OUT_DIR is writable");
}

/// Every file under `dir`, by its path from the interface's folder.
fn collect(dir: &Path, under: &str, files: &mut Vec<(String, PathBuf)>) {
    for entry in std::fs::read_dir(dir).into_iter().flatten() {
        let entry = entry.expect("the interface's folder is readable");
        let name = entry
            .file_name()
            .into_string()
            .expect("a built file's name");
        let name = format!("{under}{name}");
        if entry.file_type().expect("a file type").is_dir() {
            collect(&entry.path(), &format!("{name}/"), files);
        } else {
            files.push((name, entry.path()));
        }
    }
}
