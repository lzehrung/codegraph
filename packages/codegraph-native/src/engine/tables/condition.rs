//! When a Go file is part of a build.

use crate::engine::facts::BuildTag;

const SYSTEMS: [&str; 18] = [
    "aix",
    "android",
    "darwin",
    "dragonfly",
    "freebsd",
    "hurd",
    "illumos",
    "ios",
    "js",
    "linux",
    "nacl",
    "netbsd",
    "openbsd",
    "plan9",
    "solaris",
    "wasip1",
    "windows",
    "zos",
];

const ARCHITECTURES: [&str; 24] = [
    "386",
    "amd64",
    "amd64p32",
    "arm",
    "armbe",
    "arm64",
    "arm64be",
    "loong64",
    "mips",
    "mipsle",
    "mips64",
    "mips64le",
    "mips64p32",
    "mips64p32le",
    "ppc",
    "ppc64",
    "ppc64le",
    "riscv",
    "riscv64",
    "s390",
    "s390x",
    "sparc",
    "sparc64",
    "wasm",
];

/// Everything that must hold for a file to be built: its constraint, and what its name says. Most files have none.
pub(crate) fn conditions_of(path: &str, constraint: Option<&BuildTag>) -> Vec<BuildTag> {
    let mut found: Vec<_> = constraint.cloned().into_iter().collect();
    let name = path.rsplit('/').next().unwrap_or(path);
    let name = name.split('.').next().unwrap_or(name);
    // What stands before the first `_` is only a name, so every build has `windows.go`.
    let mut parts: Vec<_> = name.split('_').skip(1).collect();
    parts.pop_if(|last| *last == "test");
    let last = parts.pop();
    let architecture = last.filter(|part| ARCHITECTURES.contains(part));
    let system = if architecture.is_some() { parts.pop() } else { last };
    let system = system.filter(|part| SYSTEMS.contains(part));
    let of_name = [system, architecture].into_iter().flatten().map(|part| BuildTag::Is(part.into()));
    for part in of_name.chain(path.ends_with("_test.go").then_some(BuildTag::Test)) {
        if !found.contains(&part) {
            found.push(part);
        }
    }
    found
}

/// What must hold for one file and is not `given`.
pub(crate) fn missing<'c>(wanted: &'c [BuildTag], given: &[&BuildTag]) -> Vec<&'c BuildTag> {
    wanted.iter().filter(|part| !given.contains(part)).collect()
}

/// Whether every build has exactly one of two files, of which each lacks these conditions of the other.
pub(crate) fn are_opposite(left: &[&BuildTag], right: &[&BuildTag]) -> bool {
    matches!((left, right), ([one], [other]) if one.excludes(other))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_name_can_name_a_platform_or_a_test() {
        let shown = |path: &str, constraint: Option<BuildTag>| {
            let parts = conditions_of(path, constraint.as_ref()).into_iter().map(|part| match part {
                BuildTag::Is(tag) => tag.into(),
                BuildTag::Not(tag) => format!("!{tag}"),
                BuildTag::Other(text) => text.into(),
                BuildTag::Test => "test".to_string(),
            });
            parts.collect::<Vec<_>>().join(" ")
        };
        for (path, expected) in [
            ("/p/pipe.go", ""),
            ("/p/windows.go", ""),
            ("/p_linux/pipe_unix.go", ""),
            ("/p/pipe_windows.go", "windows"),
            ("/p/pipe_arm64.go", "arm64"),
            ("/p/pipe_linux_amd64_test.go", "linux amd64 test"),
            ("/p/pipe_other_amd64.pb.go", "amd64"),
            ("/p/pipe_test.go", "test"),
        ] {
            assert_eq!(shown(path, None), expected, "{path}");
        }
        assert_eq!(shown("/p/pipe_windows.go", Some(BuildTag::Is("windows".into()))), "windows");
        assert_eq!(shown("/p/pipe_windows.go", Some(BuildTag::Not("race".into()))), "!race windows");
    }
}
