//! What the manifests of Node packages say about where a module name leads: `package.json`, and the options of the
//! TypeScript compiler.

use super::json::Json;

/// What a `package.json` says. Two texts that agree on this lead every import to the same place.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Package {
    pub directory: Box<str>,
    pub name: Option<Box<str>>,
    /// The files that stand for the whole package if it has no `exports`: its types before its code.
    pub entries: Vec<Box<str>>,
    pub exports: Option<Json>,
    /// Where names that start with `#` lead.
    pub imports: Option<Json>,
    /// Dependencies that the package manager takes from a folder. Which folder that is, nobody here works out.
    pub linked: Vec<Box<str>>,
}

/// Patterns of module names, each with the places to look at.
pub(crate) type Mappings = Vec<(Box<str>, Vec<Box<str>>)>;

/// The compiler options that place modules, as one file writes them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Config {
    pub directory: Box<str>,
    /// The configs that this one starts from. A later one counts more, and what stands here counts most.
    pub extends: Vec<Box<str>>,
    /// `baseUrl`
    pub base: Option<Box<str>>,
    /// `paths`
    pub paths: Option<Mappings>,
    /// `customConditions`: more conditions that hold for the `exports` of packages.
    pub conditions: Option<Vec<Box<str>>>,
}

impl Package {
    pub(super) fn parse(directory: &str, text: &str) -> Option<Self> {
        const DEPENDENCIES: [&str; 4] = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
        const FOLDERS: [&str; 4] = ["workspace:", "file:", "link:", "portal:"];
        let json = Json::parse(text)?;
        let text = |key: &str| json.get(key).and_then(Json::text).map(Box::from);
        let is_folder =
            |version: &Json| version.text().is_some_and(|text| FOLDERS.iter().any(|at| text.starts_with(at)));
        let dependencies = DEPENDENCIES.iter().filter_map(|key| json.get(key)).flat_map(Json::entries);
        Some(Self {
            directory: directory.into(),
            name: text("name"),
            entries: ["types", "typings", "main"].into_iter().filter_map(text).collect(),
            exports: json.get("exports").cloned(),
            imports: json.get("imports").cloned(),
            linked: dependencies.filter(|(_, version)| is_folder(version)).map(|(name, _)| name.clone()).collect(),
        })
    }
}

impl Config {
    pub(super) fn parse(directory: &str, text: &str) -> Option<Self> {
        let json = Json::parse(text)?;
        let options = json.get("compilerOptions");
        let option = |key: &str| options.and_then(|options| options.get(key));
        let paths = option("paths")
            .map(|paths| paths.entries().iter().map(|(pattern, targets)| (pattern.clone(), targets.texts())).collect());
        Some(Self {
            directory: directory.into(),
            extends: json.get("extends").map(Json::texts).unwrap_or_default(),
            base: option("baseUrl").and_then(Json::text).map(Into::into),
            paths,
            conditions: option("customConditions").map(Json::texts),
        })
    }
}

/// The entry of a table of patterns that fits a name best, with what its star stands for: the name itself, or else the
/// pattern with the longest text before the star.
pub(crate) fn best_match<'t, 'n, T>(
    table: impl Iterator<Item = (&'t str, T)>,
    name: &'n str,
) -> Option<(&'t str, &'n str, T)> {
    let fitting = table.filter_map(|(pattern, value)| {
        let Some((before, after)) = pattern.split_once('*') else {
            return (pattern == name).then_some((usize::MAX, (pattern, "", value)));
        };
        let star = name.strip_prefix(before)?.strip_suffix(after)?;
        Some((before.len(), (pattern, star, value)))
    });
    // Of two that fit alike the first one counts.
    fitting.reduce(|best, next| if next.0 > best.0 { next } else { best }).map(|(_, found)| found)
}

/// The places that a map of `exports` or `imports` names for a key, in the order in which they are tried. A place whose
/// file does not exist gives way to the next one, as it does for the compiler.
pub(crate) fn mapped_places(map: &Json, key: &str, holds: &impl Fn(&str) -> bool) -> Vec<String> {
    let mut places = Vec::new();
    let is_table = map.entries().iter().any(|(key, _)| key.starts_with(['.', '#']));
    if is_table {
        let table = map.entries().iter().map(|(pattern, place)| (pattern.as_ref(), place));
        if let Some((_, star, place)) = best_match(table, key) {
            collect(place, star, holds, &mut places);
        }
    } else if key == "." {
        collect(map, "", holds, &mut places);
    }
    places
}

fn collect(place: &Json, star: &str, holds: &impl Fn(&str) -> bool, places: &mut Vec<String>) {
    match place {
        Json::Text(path) => places.push(path.replace('*', star)),
        Json::List(each) => each.iter().for_each(|place| collect(place, star, holds, places)),
        Json::Object(conditions) => {
            for (_, place) in conditions.iter().filter(|(condition, _)| holds(condition)) {
                collect(place, star, holds, places);
            }
        }
        Json::Other => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_parts_of_a_package_that_place_modules() {
        let text = r#"{ "name": "@a/kit", "version": "1.0.0", "main": "lib.js", "types": "lib.d.ts",
            "dependencies": { "x": "^1", "y": "workspace:*" }, "peerDependencies": { "z": "file:../z" } }"#;
        let package = Package::parse("/p/kit", text).unwrap();
        assert_eq!(package.name.as_deref(), Some("@a/kit"));
        assert_eq!(package.entries, ["lib.d.ts".into(), "lib.js".into()]);
        assert_eq!(package.linked, ["y".into(), "z".into()]);
        assert_eq!(Package::parse("/p/kit", &text.replace("1.0.0", "2.0.0")), Some(package));
        assert_eq!(Package::parse("/p/kit", "{ \"name\": "), None);
    }

    #[test]
    fn reads_a_config_with_comments() {
        let text = "// base\n{ \"extends\": \"./base\", /* own */ \"compilerOptions\": { \"paths\": { \"@\\u002f*\": [\"src/*\"], }, }, } // end";
        let config = Config::parse("/p", text).unwrap();
        assert_eq!(config.extends, ["./base".into()]);
        assert_eq!(config.paths, Some(vec![("@/*".into(), vec!["src/*".into()])]));
        assert_eq!((config.base, config.conditions), (None, None));
        assert_eq!(Config::parse("/p", "\n").unwrap().paths, None);
    }

    #[test]
    fn a_key_takes_the_best_pattern_and_every_condition_that_holds() {
        let map = r#"{ "./*": "./src/*.ts", "./in/*": null, "./a": { "browser": "./b.js", "types": "./a.d.ts",
            "import": ["./a.mjs", { "default": "./a.js" }] }, "./x/*.js": "./x/*/*.ts" }"#;
        let map = Json::parse(map).unwrap();
        let places = |key: &str| mapped_places(&map, key, &|condition| condition != "browser").join(" ");
        assert_eq!(places("./a"), "./a.d.ts ./a.mjs ./a.js");
        assert_eq!(places("./b/c"), "./src/b/c.ts");
        assert_eq!(places("./x/y.js"), "./x/y/y.ts");
        assert_eq!((places("./in/a"), places(".")), (String::new(), String::new()));
        let one = Json::parse("\"./main.js\"").unwrap();
        assert_eq!(mapped_places(&one, ".", &|_| true), ["./main.js"]);
        assert_eq!(mapped_places(&one, "./main.js", &|_| true), [""; 0]);
    }
}
