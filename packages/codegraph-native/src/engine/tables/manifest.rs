//! Manifests that decide which files see each other. They are table entries like any other, so an edited one reaches
//! exactly the files whose imports asked for it. This is the one list of their kinds.

pub(crate) use super::ecma_manifest::{Config, Package};
use super::{directory_of, go_manifest, join, php_composer};
use crate::engine::name::Name;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Manifest {
    GoModule(go_manifest::Module),
    GoWork(go_manifest::Work),
    Package(Package),
    Config(Config),
    /// The directories of the packages that the others can import by name, one per line. TypeScript has found them the
    /// way a package manager links them into `node_modules`, which is the path of this manifest.
    Linked(Vec<Box<str>>),
    /// The directories from which imports count, one per line, as TypeScript has read them from the manifest.
    Roots(Vec<Box<str>>),
    /// Local dependency names and entry points (empty name), as read by the project resolver.
    Targets(Vec<(Name, Box<str>)>),
    /// What a project of C# has for each of its files as if a `using` stood there, one per line. TypeScript has read it from
    /// the project files of the directory.
    Usings(Vec<Box<str>>),
    /// Where the options of a build lead names that nothing in the project explains, for the files of one directory: the
    /// name, and the file for a clause and for `require`. TypeScript has looked for them.
    Redirects(Vec<(Name, [Box<str>; 2])>),
    /// Where an autoloader finds classes.
    Composer(php_composer::Composer),
    /// A directory boundary, regardless of what the build file says.
    Directory,
    /// There is a manifest, and nobody knows what it says.
    Unread,
}

impl Manifest {
    pub(crate) fn parse(path: &str, text: Option<&str>) -> Option<Self> {
        let directory = directory_of(path)?;
        let name = path.rsplit('/').next()?;
        let Some(text) = text else { return Some(Self::Unread) };
        let text = text.trim_start_matches('\u{feff}');
        match name {
            "go.mod" => go_manifest::module(directory, text).map(Self::GoModule),
            "go.work" => Some(Self::GoWork(go_manifest::work(directory, text))),
            // The package manager takes nothing from a broken `package.json`. A config still tells that there is one.
            "package.json" => Package::parse(directory, text).map(Self::Package),
            "node_modules" => Some(Self::Linked(text.lines().map(Into::into).collect())),
            ".build-directory" => Some(Self::Directory),
            ".redirects" => {
                let row = |line: &str| {
                    let mut parts = line.split('\t');
                    let [name, clause, call] = [parts.next()?, parts.next()?, parts.next()?];
                    Some((Name::new(name), [clause.into(), call.into()]))
                };
                Some(Self::Redirects(text.lines().filter_map(row).collect()))
            }
            ".csproj" => Some(Self::Usings(text.lines().map(Into::into).collect())),
            "pyproject.toml" => Some(Self::Roots(text.lines().map(|root| join(directory, root).into()).collect())),
            "composer.json" => Some(php_composer::Composer::parse(directory, text).map_or(Self::Unread, Self::Composer)),
            "Cargo.toml" => Some(crate::engine::resolve::rust::targets(directory, text)),
            _ => Some(Config::parse(directory, text).map_or(Self::Unread, Self::Config)),
        }
    }

    /// The files that a build for browsers takes in place of others.
    pub(super) fn replaced(&self) -> &[(Box<str>, Box<str>)] {
        match self {
            Self::Package(package) => &package.replaced,
            _ => &[],
        }
    }

    /// What a config lets elements call.
    pub(super) fn factories(&self) -> &[Box<str>] {
        match self {
            Self::Config(config) => &config.factories,
            _ => &[],
        }
    }

    /// Whether builds can take other files for one path because of their ends.
    pub(super) fn has_suffixes(&self) -> bool {
        matches!(self, Self::Config(config) if config.suffixes.as_ref().is_some_and(|each| !each.is_empty()))
    }

    /// The name under which others import what the manifest at a path stands for.
    pub(super) fn names(&self, path: &str) -> Vec<ManifestName> {
        match self {
            Self::GoModule(module) => vec![ManifestName::Module(Name::new(&module.path))],
            Self::Package(package) => package.name.iter().map(|name| ManifestName::Package(Name::new(name))).collect(),
            Self::Unread if path.ends_with("/package.json") => vec![ManifestName::AnyPackage],
            Self::Usings(usings) => {
                let words =
                    usings.iter().flat_map(|using| using.split(|each: char| !each.is_alphanumeric() && each != '_'));
                words.map(|word| ManifestName::Used(Name::new(word))).collect()
            }
            _ => Vec::new(),
        }
    }
}

/// A name that a manifest gives a part of the project.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum ManifestName {
    /// The path of a Go module.
    Module(Name),
    /// A Node package.
    Package(Name),
    /// A Node package whose name nobody could read.
    AnyPackage,
    /// Something that code declares and that the manifest uses.
    Used(Name),
}
