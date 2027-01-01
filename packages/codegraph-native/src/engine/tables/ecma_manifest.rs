//! What the manifests of Node packages say about where a module name leads: `package.json`, and the options of the
//! TypeScript compiler.

use super::join;
use super::json::Json;

/// What a `package.json` says. Two texts that agree on this lead every import to the same place.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Package {
    pub directory: Box<str>,
    pub name: Option<Box<str>>,
    /// Whether its scripts are modules, unless their names say something else: `"type": "module"`.
    pub has_modules: bool,
    /// A stylesheet entry point makes non-private members part of the package API.
    pub has_styles: bool,
    /// The files that stand for the whole package if it has no `exports`: its types before its code.
    pub entries: Vec<Box<str>>,
    /// The files that bundlers take in place of `main`.
    pub bundled: Vec<Box<str>>,
    /// The files of the package that a build for browsers replaces, with what it takes in their place. A path can leave
    /// out the end of the file, or name its folder.
    pub replaced: Vec<(Box<str>, Box<str>)>,
    pub exports: Option<Json>,
    /// Where names that start with `#` lead.
    pub imports: Option<Json>,
    /// The packages that it asks for, and whether the package manager takes them from a folder. Which folder that is,
    /// nobody here works out.
    pub dependencies: Vec<(Box<str>, bool)>,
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
    /// `moduleSuffixes`: what is tried before the end of a file, as in `kit.web.ts`, in this order.
    pub suffixes: Option<Vec<Box<str>>>,
    /// `jsxFactory`, `jsxFragmentFactory` and `reactNamespace`: what elements call, as in `dom.create`.
    pub factories: Vec<Box<str>>,
    /// `module` and `moduleResolution`, in small letters.
    pub module: Option<Box<str>>,
    pub resolution: Option<Box<str>>,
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
        let browser = json.get("browser").map_or(&[][..], Json::entries);
        let place = |path: &str| Box::from(join(directory, path));
        let replaced = browser.iter().filter_map(|(from, by)| Some((place(from), place(by.text()?)))).collect();
        Some(Self {
            directory: directory.into(),
            name: text("name"),
            has_styles: json.get("sass").is_some() || json.get("style").is_some(),
            has_modules: json.get("type").and_then(Json::text) == Some("module"),
            entries: ["types", "typings", "main"].into_iter().filter_map(text).collect(),
            bundled: ["module", "browser"].into_iter().filter_map(text).collect(),
            replaced,
            exports: json.get("exports").cloned(),
            imports: json.get("imports").cloned(),
            dependencies: dependencies.map(|(name, version)| (name.clone(), is_folder(version))).collect(),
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
        let word = |key: &str| option(key).and_then(Json::text).map(|word| word.to_lowercase().into());
        let factories = ["jsxFactory", "jsxFragmentFactory", "reactNamespace"].into_iter().filter_map(option);
        Some(Self {
            directory: directory.into(),
            extends: json.get("extends").map(Json::texts).unwrap_or_default(),
            base: option("baseUrl").and_then(Json::text).map(Into::into),
            paths,
            conditions: option("customConditions").map(Json::texts),
            suffixes: option("moduleSuffixes").map(Json::texts),
            factories: factories.filter_map(Json::text).map(Into::into).collect(),
            module: word("module"),
            resolution: word("moduleResolution"),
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

/// Whether a condition in `exports` or `imports` holds for an import.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Condition {
    Never,
    /// In some builds only: `browser`, `production`.
    Sometimes,
    /// Where nobody asks for anything else: for the compiler, and for a program that Node runs.
    Usually,
    Always,
}

/// Goes through the places that a map of `exports` or `imports` names for a key, in the order in which they are tried,
/// as far as any build gets. `visit` takes a place and whether it is a usual one, and says whether there is a file. A
/// place without one gives way to the next, as it does for the compiler.
pub(crate) fn mapped_places(
    map: &Json,
    key: &str,
    state: &impl Fn(&str) -> Condition,
    visit: &mut impl FnMut(&str, bool) -> bool,
) {
    let is_table = map.entries().iter().any(|(key, _)| key.starts_with(['.', '#']));
    if is_table {
        let table = map.entries().iter().map(|(pattern, place)| (pattern.as_ref(), place));
        if let Some((_, star, place)) = best_match(table, key) {
            walk(place, star, true, state, visit);
        }
    } else if key == "." {
        walk(map, "", true, state, visit);
    }
}

/// Returns whether no build gets any further.
fn walk(
    place: &Json,
    star: &str,
    is_usual: bool,
    state: &impl Fn(&str) -> Condition,
    visit: &mut impl FnMut(&str, bool) -> bool,
) -> bool {
    match place {
        Json::Text(path) => visit(&path.replace('*', star), is_usual),
        Json::List(each) => each.iter().any(|place| walk(place, star, is_usual, state, visit)),
        Json::Object(conditions) => conditions.iter().any(|(condition, place)| {
            let state_here = state(condition);
            let is_usual = is_usual && state_here >= Condition::Usually;
            state_here != Condition::Never
                && walk(place, star, is_usual, state, visit)
                && state_here == Condition::Always
        }),
        Json::Other => false,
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
        assert!(package.bundled.is_empty() && package.replaced.is_empty());
        let browser = r#"{ "main": "a.js", "module": "a.mjs", "browser": { "./a.js": "./b.js", "fs": false } }"#;
        let replacing = Package::parse("/p", browser).unwrap();
        assert_eq!(replacing.bundled, ["a.mjs".into()]);
        assert_eq!(replacing.replaced, [("/p/a.js".into(), "/p/b.js".into())]);
        assert_eq!(package.dependencies, [("x".into(), false), ("y".into(), true), ("z".into(), true)]);
        assert_eq!(Package::parse("/p/kit", &text.replace("1.0.0", "2.0.0")), Some(package));
        assert_eq!(Package::parse("/p/kit", "{ \"name\": "), None);
    }

    #[test]
    fn reads_a_config_with_comments() {
        let text = "// base\n{ \"extends\": \"./base\", /* own */ \"compilerOptions\": { \"paths\": { \"@\\u002f*\": [\"src/*\"], }, }, } // end";
        let config = Config::parse("/p", text).unwrap();
        assert_eq!(config.extends, ["./base".into()]);
        assert_eq!(config.paths, Some(vec![("@/*".into(), vec!["src/*".into()])]));
        assert_eq!((config.base, config.conditions, config.module), (None, None, None));
        let nodes = Config::parse("/p", r#"{ "compilerOptions": { "module": "NodeNext" } }"#).unwrap();
        assert_eq!((nodes.module.as_deref(), nodes.resolution), (Some("nodenext"), None));
        assert_eq!(Config::parse("/p", "\n").unwrap().paths, None);
    }

    #[test]
    fn a_key_takes_the_best_pattern_and_every_place_that_a_build_gets_to() {
        let map = r#"{ "./*": "./src/*.ts", "./in/*": null, "./x/*.js": "./x/*/*.ts", "./a": { "browser": "./b.js",
            "types": "./a.d.ts", "require": "./a.cjs", "import": ["./none.mjs", { "default": "./a.js" }], "default": "./c.js" } }"#;
        let map = Json::parse(map).unwrap();
        let state = |condition: &str| match condition {
            "browser" => Condition::Sometimes,
            "require" => Condition::Never,
            "types" => Condition::Usually,
            _ => Condition::Always,
        };
        let places = |map: &Json, key: &str| {
            let mut found = Vec::new();
            mapped_places(map, key, &state, &mut |place, is_usual| {
                found.push(format!("{place}{}", if is_usual { "" } else { "?" }));
                !place.contains("none")
            });
            found.join(" ")
        };
        assert_eq!(places(&map, "./a"), "./b.js? ./a.d.ts ./none.mjs ./a.js");
        assert_eq!(places(&map, "./b/c"), "./src/b/c.ts");
        assert_eq!(places(&map, "./x/y.js"), "./x/y/y.ts");
        assert_eq!(places(&map, "./in/a") + &places(&map, "."), "");
        let one = Json::parse("\"./main.js\"").unwrap();
        assert_eq!((places(&one, "."), places(&one, "./main.js")), ("./main.js".into(), String::new()));
    }
}
