//! Where the autoloader of a PHP package looks for a class, as `composer.json` says it.

use super::{join, Json};
use crate::engine::facts::php::Room;
use crate::engine::name::Name;

/// The start of a name, and the directories that hold what has it.
type Places = Vec<(Box<str>, Vec<Box<str>>)>;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Composer {
    /// `App\` stands for the directory itself.
    short: Places,
    /// The older form: the whole name is a path below the directory, and `_` in a class name is one more step.
    whole: Places,
    classes: Vec<Box<str>>,
    /// What `classes` leave out, by the part in front of a `*`, and whether there is one.
    excluded: Vec<(Box<str>, bool)>,
    files: Vec<Box<str>>,
}

/// What an autoloader makes of a file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Loads {
    No,
    /// Only if somebody reads the rule otherwise than it is written, or if nobody can read it.
    Perhaps,
    Yes,
}

fn is_inside(path: &str, place: &str) -> bool {
    path.strip_prefix(place).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// The steps from a directory to a file of PHP.
fn steps<'p>(path: &'p str, directory: &str) -> Option<&'p str> {
    path.strip_prefix(directory)?.strip_prefix('/')?.strip_suffix(".php")
}

impl Composer {
    pub(super) fn parse(directory: &str, text: &str) -> Option<Self> {
        let json = Json::parse(text)?;
        let mut found = Self::default();
        for part in ["autoload", "autoload-dev"].into_iter().filter_map(|part| json.get(part)) {
            let paths = |key: &str| -> Vec<Box<str>> {
                let texts = part.get(key).map(Json::texts).unwrap_or_default();
                texts.iter().map(|path| join(directory, path).into()).collect()
            };
            for (key, places) in [("psr-4", &mut found.short), ("psr-0", &mut found.whole)] {
                let each = part.get(key).map(Json::entries).unwrap_or_default();
                places.extend(each.iter().map(|(start, paths)| {
                    let paths = paths.texts().iter().map(|path| join(directory, path).into()).collect();
                    (start.clone(), paths)
                }));
            }
            found.classes.extend(paths("classmap"));
            // They start at the package, also with a slash in front.
            let excluded = part.get("exclude-from-classmap").map(Json::texts).unwrap_or_default();
            found.excluded.extend(excluded.iter().map(|path| {
                let plain = path.trim_start_matches('/').split('*').next().unwrap_or_default();
                (join(directory, plain).into(), path.contains('*'))
            }));
            found.files.extend(paths("files"));
        }
        Some(found)
    }

    /// Whether the autoloader finds the class with this key in a file. `is_named` says that the class has the name of the
    /// file, also in the case of its letters.
    pub(crate) fn loads(&self, path: &str, class: Name, is_named: bool) -> Loads {
        let is_it = |full: &str| is_named && Name::new(&Room::Type.full(full)) == class;
        let places = |all: &Places, is_it: &dyn Fn(&str, &str) -> bool| {
            all.iter().any(|(start, directories)| {
                directories.iter().filter_map(|directory| steps(path, directory)).any(|steps| is_it(start, steps))
            })
        };
        if places(&self.short, &|start, steps| is_it(&format!("{start}{}", steps.replace('/', "\\")))) {
            return Loads::Yes;
        }
        let taken = self.takes(path);
        if taken == Loads::Yes {
            return taken;
        }
        // Each of the last steps can be a part of the class name.
        let names = |steps: &str, each: &dyn Fn(&str) -> bool| {
            let parts: Vec<_> = steps.split('/').collect();
            (0..parts.len()).any(|at| {
                let space = parts[..at].iter().flat_map(|part| [*part, "\\"]).collect::<String>();
                each(&format!("{space}{}", parts[at..].join("_")))
            })
        };
        if places(&self.whole, &|start, steps| names(steps, &|full| full.starts_with(start) && is_it(full))) {
            return Loads::Yes;
        }
        let is_short = places(&self.whole, &|start, steps| names(steps, &|rest| is_it(&format!("{start}{rest}"))));
        if is_short { Loads::Perhaps } else { taken }
    }

    /// Whether the autoloader reads a file whatever its classes are called.
    fn takes(&self, path: &str) -> Loads {
        let left_out = self.excluded.iter().filter(|(place, _)| is_inside(path, place));
        match () {
            _ if self.files.iter().any(|file| **file == *path) => Loads::Yes,
            _ if !self.classes.iter().any(|place| is_inside(path, place)) => Loads::No,
            // Nobody here reads a pattern.
            _ => left_out.map(|(_, is_open)| if *is_open { Loads::Perhaps } else { Loads::No }).min().unwrap_or(Loads::Yes),
        }
    }

    /// The files in which the autoloader looks for a class whose name starts with what stands for a directory.
    pub(crate) fn short_places<'c>(&'c self, full: &'c str) -> impl Iterator<Item = String> + 'c {
        let short = self.short.iter().filter_map(|(start, each)| Some((full.strip_prefix(&**start)?.replace('\\', "/"), each)));
        short.flat_map(|(rest, each)| each.iter().map(move |directory| format!("{directory}/{rest}.php")))
    }

    /// The files in which the autoloader looks for a class, the best place first.
    pub(crate) fn places<'c>(&'c self, full: &'c str) -> impl Iterator<Item = String> + 'c {
        let (space, class) = full.rfind('\\').map_or(("", full), |at| full.split_at(at + 1));
        let whole = format!("{}{}", space.replace('\\', "/"), class.replace('_', "/"));
        let whole = self.whole.iter().filter(|(start, _)| full.starts_with(&**start)).map(move |(_, each)| (whole.clone(), each));
        let whole = whole.flat_map(|(rest, each)| each.iter().map(move |directory| format!("{directory}/{rest}.php")));
        self.short_places(full).chain(whole)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn composer() -> Composer {
        let text = r#"{"autoload": {
            "psr-4": {"App\\": ["src/", "lib"], "": "any"},
            "psr-0": {"Kit_": "old", "Plain\\Kit": "old"},
            "classmap": ["maps", "One.php"], "exclude-from-classmap": ["/maps/tests/", "maps/old/**/All.php"], "files": ["fn.php"]
        }, "autoload-dev": {"psr-4": {"App\\Tests\\": "tests/"}}}"#;
        Composer::parse("/p", text).unwrap()
    }

    fn loads(path: &str, class: &str) -> Loads {
        composer().loads(path, Name::new(&Room::Type.full(class)), true)
    }

    #[test]
    fn each_kind_of_rule_leads_to_its_own_path() {
        for (path, class) in [
            ("/p/src/Kit/Row.php", "App\\Kit\\Row"),
            ("/p/lib/Row.php", "App\\Row"),
            ("/p/tests/Row.php", "App\\Tests\\Row"),
            ("/p/any/Row.php", "Row"),
            ("/p/old/Kit/Box.php", "Kit_Box"),
            ("/p/old/Plain/Kit/Big/Box.php", "Plain\\Kit\\Big_Box"),
            ("/p/maps/deep/all.php", "Whatever"),
            ("/p/One.php", "Two"),
            ("/p/fn.php", "Three"),
        ] {
            assert_eq!(loads(path, class), Loads::Yes, "{class}");
        }
        for (path, class) in [
            ("/p/src/Row.php", "App\\Kit\\Row"),
            ("/p/srcs/Row.php", "App\\Row"),
            ("/p/old/Plain/Kit/Big/Box.php", "Plain\\Kit\\Box"),
            ("/p/maps/tests/All.php", "All"),
        ] {
            assert_eq!(loads(path, class), Loads::No, "{class}");
        }
        assert_eq!(loads("/p/old/Box.php", "Kit_Box"), Loads::Perhaps);
        assert_eq!(loads("/p/maps/old/deep/All.php", "All"), Loads::Perhaps);
        assert_eq!(composer().loads("/p/src/Row.php", Name::new("\\app\\row"), false), Loads::No);
    }

    #[test]
    fn a_missing_class_is_looked_for_where_it_would_be() {
        let composer = composer();
        let places: Vec<_> = composer.places("App\\Kit\\Row").collect();
        assert_eq!(places, ["/p/src/Kit/Row.php", "/p/lib/Kit/Row.php", "/p/any/App/Kit/Row.php"]);
        assert!(composer.places("Kit_Box").any(|path| path == "/p/old/Kit/Box.php"));
    }
}
