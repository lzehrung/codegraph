//! Paths as table keys. TypeScript hands over absolute paths with forward slashes; nothing here touches the disk.

use crate::engine::name::hash_of;

/// The ends of files without code. Any other file can pass on what the project declares, also one with an end that only
/// a config of the project knows.
pub(crate) const DATA: [&str; 40] = [
    ".avif", ".bmp", ".css", ".csv", ".eot", ".flac", ".gif", ".glsl", ".gql", ".graphql", ".ico", ".jpeg", ".jpg",
    ".json", ".json5", ".jsonc", ".less", ".md", ".mp3", ".mp4", ".node", ".ogg", ".otf", ".pcss", ".pdf", ".png",
    ".postcss", ".sass", ".scss", ".sql", ".styl", ".svg", ".toml", ".ttf", ".txt", ".wasm", ".webp", ".woff",
    ".woff2", ".yaml",
];

/// The identity of a path on the file system the project lives on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct PathKey(u64);

/// Where the project is, and whether two spellings that differ in case are one file there.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct PathRules {
    pub root: Box<str>,
    pub fold_case: bool,
}

impl PathRules {
    pub(crate) fn key(&self, path: &str) -> PathKey {
        PathKey(if self.fold_case { hash_of(path.to_lowercase()) } else { hash_of(path) })
    }

    /// The directory and those around it, up to the project root.
    pub(crate) fn upwards<'p>(&self, directory: &'p str) -> impl Iterator<Item = &'p str> + use<'p> {
        let end = self.root.len();
        std::iter::successors(Some(directory), |each| directory_of(each)).take_while(move |each| each.len() >= end)
    }
}

/// The directory of a path, or nothing for a path without one.
pub(crate) fn directory_of(path: &str) -> Option<&str> {
    path.rfind('/').map(|end| &path[..end])
}

/// `relative` seen from `directory`, with `.` and `..` resolved.
pub(crate) fn join(directory: &str, relative: &str) -> String {
    let absolute = relative.starts_with('/') || relative.as_bytes().get(1) == Some(&b':');
    let mut joined = String::from(if absolute { "" } else { directory });
    for (index, part) in relative.split('/').enumerate() {
        match part {
            "" | "." => {}
            ".." => joined.truncate(directory_of(&joined).map_or(0, str::len)),
            _ if absolute && index == 0 => joined.push_str(part),
            _ => {
                joined.push('/');
                joined.push_str(part);
            }
        }
    }
    joined
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn joins_relative_and_absolute_paths() {
        assert_eq!(join("C:/work/app", "../lib/./x"), "C:/work/lib/x");
        assert_eq!(join("/work/app", "."), "/work/app");
        assert_eq!(join("C:/work", "D:/other/x"), "D:/other/x");
        assert_eq!(join("/work", "/other"), "/other");
    }

    #[test]
    fn keys_follow_the_case_rule_of_the_file_system() {
        let rules = PathRules { root: "C:/work".into(), fold_case: true };
        assert_eq!(rules.key("C:/A"), rules.key("c:/a"));
        assert_ne!(PathRules::default().key("C:/A"), PathRules::default().key("c:/a"));
        assert_eq!(rules.upwards("C:/work/a/b").collect::<Vec<_>>(), ["C:/work/a/b", "C:/work/a", "C:/work"]);
    }
}
