use std::path::{Path, PathBuf};

fn main() {
    napi_build::setup();
    // Stable FNV-1a over the named inputs, also computed by the checkout's conformance runner.
    // The same digest namespaces cached facts; identical package versions do not imply identical rules.
    let mut files = vec!["Cargo.lock".into(), "Cargo.toml".into(), "build.rs".into()];
    // Watch the directory as well as the named files so new inputs invalidate a prior digest.
    for input in ["Cargo.lock", "Cargo.toml", "build.rs", "src"] {
        println!("cargo:rerun-if-changed={input}");
    }
    source_files(Path::new("src"), &mut files);
    let mut files: Vec<_> = files
        .into_iter()
        .map(|file| file.to_str().unwrap().replace('\\', "/"))
        .collect();
    files.sort();
    let mut hash = 0xcbf29ce484222325_u64;
    for file in files {
        let bytes = std::fs::read(&file).unwrap();
        for byte in file.bytes().chain([0]).chain(bytes).chain([0]) {
            hash = (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3);
        }
    }
    println!("cargo:rustc-env=ENGINE_SOURCES={hash:016x}");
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
