use std::hash::{DefaultHasher, Hasher};
use std::path::{Path, PathBuf};

fn main() {
    napi_build::setup();
    // What the engine keeps of a text depends on its rules and grammars. A store keeps it under the hash of both, because
    // two builds in one workspace have the same version and path.
    let mut files = vec![PathBuf::from("Cargo.lock")];
    source_files(Path::new("src"), &mut files);
    files.sort();
    let mut hash = DefaultHasher::new();
    for file in &files {
        println!("cargo:rerun-if-changed={}", file.display());
        hash.write(&std::fs::read(file).unwrap());
    }
    println!("cargo:rustc-env=ENGINE_SOURCES={:016x}", hash.finish());
}

fn source_files(directory: &Path, found: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(directory).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            source_files(&path, found);
        } else {
            found.push(path);
        }
    }
}
