//! When a Go file is part of a build.
//!
//! The tags that some files mention tell builds apart. [`Builds`] has one bit for each kind of build that they allow, so
//! the conditions of a file are the set of the builds that have it.

use crate::engine::facts::BuildTag;
use crate::engine::rules::Relation;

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

/// Systems with the tag `unix`.
const UNIX: [&str; 12] = [
    "aix",
    "android",
    "darwin",
    "dragonfly",
    "freebsd",
    "hurd",
    "illumos",
    "ios",
    "linux",
    "netbsd",
    "openbsd",
    "solaris",
];

/// Stands for [`BuildTag::Test`] among the tags. No tag has a space.
const TESTS: &str = "with tests";

/// The newest release of Go known here. Nobody builds with a later one without asking for it.
const NEWEST_RELEASE: u32 = 27;

/// The number of a release in its tag, which every later release has as well: `go1.21`.
fn release(tag: &str) -> Option<u32> {
    tag.strip_prefix("go1.")?.parse().ok()
}

/// The system whose files this one takes as well.
fn parent(system: &str) -> &str {
    match system {
        "android" => "linux",
        "illumos" => "solaris",
        "ios" => "darwin",
        _ => system,
    }
}

/// Every kind of build that some tags allow: one system, one architecture, one release, and any of the other tags.
pub(crate) struct Builds<'c> {
    /// The builds that have each tag.
    tags: Vec<(&'c str, u128)>,
    pub all: u128,
    /// Those that nobody has to ask for, whatever the platform is.
    pub default: u128,
}

impl<'c> Builds<'c> {
    /// The builds for the conditions of some files. Nothing if one of them cannot be read, or if there are too many.
    pub(crate) fn of(files: &[&'c [BuildTag]]) -> Option<Self> {
        let mut tags = Vec::new();
        for condition in files.iter().copied().flatten() {
            read(condition, &mut |tag| {
                if !tags.contains(&tag) {
                    tags.push(tag);
                }
                0
            })?;
        }
        let (systems, rest): (Vec<&str>, Vec<&str>) = tags.iter().partition(|tag| SYSTEMS.contains(tag));
        let (architectures, rest): (Vec<_>, Vec<_>) = rest.into_iter().partition(|tag| ARCHITECTURES.contains(tag));
        let (of_release, mut free): (Vec<_>, Vec<_>) = rest.into_iter().partition(|tag| release(tag).is_some());
        let mut releases: Vec<_> = of_release.into_iter().filter_map(release).collect();
        releases.sort_unstable();
        free.retain(|tag| *tag != "unix");
        // Besides those that are named there is any other system, with `unix` or without, and any other architecture.
        let kinds = [systems.len() + 2, architectures.len() + 1, releases.len() + 1];
        let count = kinds.iter().product::<usize>() << free.len().min(8);
        if count > u128::BITS as usize {
            return None;
        }
        let parts = |build: usize| {
            let (system, rest) = (build % kinds[0], build / kinds[0]);
            (system, rest % kinds[1], rest / kinds[1] % kinds[2], rest / kinds[1] / kinds[2])
        };
        let has = |tag: &str, build: usize| {
            let (system, architecture, known, given) = parts(build);
            let named = systems.get(system);
            match free.iter().position(|each| *each == tag) {
                Some(at) => given >> at & 1 == 1,
                None if tag == "unix" => named.map_or(system == systems.len(), |system| UNIX.contains(system)),
                None => {
                    let is_system = named.is_some_and(|system| *system == tag || parent(system) == tag);
                    let is_known = release(tag).is_some_and(|number| releases[..known].contains(&number));
                    is_system || is_known || architectures.get(architecture) == Some(&tag)
                }
            }
        };
        let set = |holds: &dyn Fn(usize) -> bool| {
            (0..count).filter(|build| holds(*build)).fold(0, |found, build| found | 1u128 << build)
        };
        let usual = free.iter().enumerate().filter(|(_, tag)| matches!(**tag, "gc" | "cgo"));
        let usual = usual.fold(0, |found, (at, _)| found | 1 << at);
        let newest = releases.iter().filter(|number| **number <= NEWEST_RELEASE).count();
        let default = set(&|build| matches!(parts(build), (_, _, known, given) if known == newest && given == usual));
        let tags = tags.iter().map(|tag| (*tag, set(&|build| has(tag, build)))).collect();
        Some(Self { tags, all: set(&|_| true), default })
    }

    /// The builds that have a file with these conditions, which are among those that the table is for.
    pub(crate) fn with(&self, conditions: &'c [BuildTag]) -> u128 {
        let mut having = |tag| self.tags.iter().find(|(each, _)| *each == tag).map_or(0, |(_, builds)| *builds);
        conditions.iter().filter_map(|each| read(each, &mut having)).fold(self.all, |found, each| found & each)
    }
}

/// The builds in which a condition holds, from those that have each of its tags.
fn read<'c>(condition: &'c BuildTag, having: &mut dyn FnMut(&'c str) -> u128) -> Option<u128> {
    match condition {
        BuildTag::Is(tag) => Some(having(tag)),
        BuildTag::Not(tag) => Some(!having(tag)),
        BuildTag::Test => Some(having(TESTS)),
        BuildTag::Other(written) => {
            let mut rest = Constraint(written.strip_prefix("//go:build")?, MOST_GROUPS);
            rest.any(having).filter(|_| rest.0.trim().is_empty())
        }
    }
}

/// Go refuses a constraint of more than 1,000 parts. Each group is one more call here, and the stack has an end.
const MOST_GROUPS: u32 = 1_000;

/// What is still to be read of a written constraint, `(linux || darwin) && !cgo`, and how many groups it may still open.
struct Constraint<'c>(&'c str, u32);

impl<'c> Constraint<'c> {
    fn take(&mut self, token: &str) -> bool {
        let rest = self.0.trim_start().strip_prefix(token);
        self.0 = rest.unwrap_or(self.0);
        rest.is_some()
    }

    fn any(&mut self, having: &mut dyn FnMut(&'c str) -> u128) -> Option<u128> {
        let mut found = self.all(having)?;
        while self.take("||") {
            found |= self.all(having)?;
        }
        Some(found)
    }

    fn all(&mut self, having: &mut dyn FnMut(&'c str) -> u128) -> Option<u128> {
        let mut found = self.one(having)?;
        while self.take("&&") {
            found &= self.one(having)?;
        }
        Some(found)
    }

    fn one(&mut self, having: &mut dyn FnMut(&'c str) -> u128) -> Option<u128> {
        let negated = self.take("!");
        if negated && self.0.trim_start().starts_with('!') {
            return None;
        }
        self.atom(having).map(|found| if negated { !found } else { found })
    }

    fn atom(&mut self, having: &mut dyn FnMut(&'c str) -> u128) -> Option<u128> {
        if self.take("(") {
            self.1 = self.1.checked_sub(1)?;
            let found = self.any(having)?;
            return self.take(")").then_some(found);
        }
        let text = self.0.trim_start();
        let end = text.find(|each: char| !each.is_alphanumeric() && !matches!(each, '_' | '.')).unwrap_or(text.len());
        let (tag, rest) = text.split_at(end);
        self.0 = rest;
        (!tag.is_empty()).then(|| having(tag))
    }
}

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

/// Two files whose conditions nobody can prove apart can be in one build.
pub(crate) fn relation(left: &[BuildTag], right: &[BuildTag]) -> Relation {
    if left.is_empty() && right.is_empty() {
        return Relation::Together;
    }
    let Some(builds) = Builds::of(&[left, right]) else { return Relation::Together };
    let (left_builds, right_builds) = (builds.with(left), builds.with(right));
    if left_builds & right_builds != 0 {
        return Relation::Together;
    }
    if left_builds != 0 && right_builds != 0 {
        let common: Vec<_> = left.iter().filter(|each| right.contains(each)).cloned().collect();
        if left_builds | right_builds == builds.with(&common) {
            return Relation::Paired;
        }
    }
    Relation::Separate
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_constraint_is_the_set_of_the_builds_that_it_allows() {
        let written = |text: &str| vec![BuildTag::Other(format!("//go:build {text}").into())];
        let opposite = |left: &str, right: &str| relation(&written(left), &written(right)) == Relation::Paired;
        for (left, right) in [
            ("linux || darwin", "!linux && !darwin"),
            ("!a && !b && !(c && (linux || windows))", "a || b || c && (windows || linux)"),
            ("unix", "windows || plan9 || js || wasip1 || !unix && !windows && !plan9 && !js && !wasip1"),
            // A build has one system, and Android takes the files for Linux.
            ("linux && !(windows)", "!linux"),
            ("linux", "!linux && !android"),
            // It has all releases up to its own.
            ("go1.20 && go1.21", "!go1.21"),
        ] {
            assert!(opposite(left, right), "{left} and {right}");
        }
        for (left, right) in [
            ("linux", "darwin"),
            ("android", "!linux"),
            ("linux && a", "!linux && !a"),
            ("go1.20", "!go1.21"),
            // Not a constraint.
            ("a b", "!(a b)"),
            ("(a", "!a"),
            ("a || ", "!a"),
            ("!!a", "!a"),
            // Too many builds.
            ("a && b && c && d && e && f && g && h", "!(a && b && c && d && e && f && g && h)"),
        ] {
            assert!(!opposite(left, right), "{left} and {right}");
        }
        for (text, is_default) in [
            ("!a && !b && !(c && (linux || windows))", true),
            ("go1.21 && !go1.99 && cgo && gc", true),
            ("linux || !linux", true),
            ("linux", false),
            ("!windows", false),
            ("a", false),
            ("go1.99", false),
        ] {
            let conditions = written(text);
            let builds = Builds::of(&[&conditions]).unwrap();
            assert_eq!(builds.default & !builds.with(&conditions) == 0, is_default, "{text}");
        }
    }

    /// A stack overflow ends the whole process, so no text may decide how deep the reader goes.
    #[test]
    fn a_constraint_with_too_many_groups_says_nothing() {
        let nested = |groups: usize, tag: &str| {
            let text = format!("//go:build {}{tag}{}", "(".repeat(groups), ")".repeat(groups));
            vec![BuildTag::Other(text.into())]
        };
        let apart = |groups| relation(&nested(groups, "linux"), &nested(groups, "windows")) == Relation::Separate;
        assert!(apart(MOST_GROUPS as usize));
        assert!(!apart(MOST_GROUPS as usize + 1));
        assert!(!apart(100_000));
    }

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
