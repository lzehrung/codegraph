//! Manifests that decide which files see each other. They are table entries like any other, so an edited `go.work`
//! reaches exactly the files whose imports asked for it.

use super::{directory_of, join, Config, Package};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Manifest {
    GoModule(GoModule),
    GoWork(GoWork),
    Package(Package),
    Config(Config),
    /// The directories of the packages that the others can import by name, one per line. TypeScript has found them the
    /// way a package manager links them into `node_modules`, which is the path of this manifest.
    Linked(Vec<Box<str>>),
    /// There is a manifest, and nobody knows what it says.
    Unread,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct GoModule {
    pub path: Box<str>,
    /// Import path prefix and the directory that a local `replace` puts in its place.
    pub replacements: Vec<(Box<str>, Box<str>)>,
}

/// The directories a workspace uses, in order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct GoWork {
    pub uses: Vec<Box<str>>,
}

impl Manifest {
    pub(crate) fn parse(path: &str, text: Option<&str>) -> Option<Self> {
        let directory = directory_of(path)?;
        let name = path.rsplit('/').next()?;
        let Some(text) = text else { return Some(Self::Unread) };
        let text = text.trim_start_matches('\u{feff}');
        match name {
            "go.mod" => go_module(directory, text).map(Self::GoModule),
            "go.work" => Some(Self::GoWork(go_work(directory, text))),
            // The package manager takes nothing from a broken `package.json`. A config still tells that there is one.
            "package.json" => Package::parse(directory, text).map(Self::Package),
            "node_modules" => Some(Self::Linked(text.lines().map(Into::into).collect())),
            _ => Some(Config::parse(directory, text).map_or(Self::Unread, Self::Config)),
        }
    }
}

/// The directives of a Go manifest as (verb, rest), with blocks `verb ( ... )` unfolded.
fn directives(text: &str) -> impl Iterator<Item = (&str, &str)> {
    let mut block = None;
    text.lines().filter_map(move |line| {
        let line = line.split("//").next().unwrap_or_default().trim();
        if line.is_empty() {
            return None;
        }
        if let Some(verb) = block {
            if line.starts_with(')') {
                block = None;
                return None;
            }
            return Some((verb, line));
        }
        let (verb, rest) = line.split_once(|each: char| each.is_whitespace() || each == '(')?;
        if line.ends_with('(') {
            block = Some(verb);
            return None;
        }
        Some((verb, rest.trim()))
    })
}

fn unquote(text: &str) -> &str {
    text.trim().trim_matches(['"', '`', '\''])
}

fn go_module(directory: &str, text: &str) -> Option<GoModule> {
    let mut path = None;
    let mut replacements = Vec::new();
    for (verb, rest) in directives(text) {
        if verb == "module" && path.is_none() {
            path = Some(unquote(rest).into());
        }
        let Some((from, to)) = rest.split_once("=>").filter(|_| verb == "replace") else { continue };
        let from = from.split_whitespace().next().map(unquote).unwrap_or_default();
        let to = to.split_whitespace().next().map(unquote).unwrap_or_default();
        let local = to.starts_with('.') || to.starts_with('/') || to.as_bytes().get(1) == Some(&b':');
        if !from.is_empty() && local {
            replacements.push((from.into(), join(directory, &to.replace('\\', "/")).into()));
        }
    }
    Some(GoModule { path: path?, replacements })
}

fn go_work(directory: &str, text: &str) -> GoWork {
    let uses = directives(text).filter(|(verb, _)| *verb == "use");
    GoWork { uses: uses.map(|(_, used)| join(directory, &unquote(used).replace('\\', "/")).into()).collect() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_go_manifests() {
        let module =
            "module example.com/app // the app\n\nreplace (\n\texample.com/x v1.0.0 => ../x\n\tb => c v1.2.3\n)\n";
        assert_eq!(
            Manifest::parse("/work/app/go.mod", Some(module)),
            Some(Manifest::GoModule(GoModule {
                path: "example.com/app".into(),
                replacements: vec![("example.com/x".into(), "/work/x".into())],
            }))
        );
        let work = "go 1.22\nuse ./one\nuse (\n  ./two // second\n  \"three\"\n)\n";
        let uses = ["/work/one", "/work/two", "/work/three"].map(Into::into).to_vec();
        assert_eq!(Manifest::parse("/work/go.work", Some(work)), Some(Manifest::GoWork(GoWork { uses })));
        assert_eq!(Manifest::parse("/work/go.mod", Some("go 1.22\n")), None);
        assert_eq!(Manifest::parse("/work/go.mod", None), Some(Manifest::Unread));
    }
}
