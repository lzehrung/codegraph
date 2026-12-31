//! Where ECMAScript modules lead, and what CommonJS modules hand out.

use std::collections::BTreeSet;

use super::support::{ask, everything, uses_of, Fixture, UNREAD};
use crate::engine::answers::Purpose;
use crate::engine::generation::Generation;

/// What the name at `quote` in `user.ts` or `user.js` means in a project with these files besides.
fn meant(files: &[(&str, &str)], user: &str, quote: &str) -> String {
    let path = if files.iter().any(|(path, _)| path.ends_with(".js")) { "app/user.js" } else { "app/user.ts" };
    let files: Vec<_> = files.iter().copied().chain([(path, user)]).collect();
    ask(&Fixture::new(&files).now(), path, user, quote).join(", ")
}

const RUN: &str = "export function run() {}\n";

#[test]
fn a_path_stands_for_a_file_and_then_for_a_folder() {
    let at = |from: &str, files: &[(&str, &str)]| {
        meant(files, &format!("import {{ run }} from '{from}'\nrun()\n"), "|run()").replace(":1:17 run", "")
    };
    let (file, folder, script) = (("app/kit.ts", RUN), ("app/kit/index.ts", RUN), ("app/kit.mts", RUN));
    assert_eq!(at("./kit", &[folder, script, file]), "app/kit.ts");
    assert_eq!(at("./kit", &[folder, script]), "app/kit.mts");
    assert_eq!(at("./kit", &[folder]), "app/kit/index.ts");
    // What is written with the extension of the output is the source.
    assert_eq!(at("./kit.js", &[folder, script, file]), "app/kit.ts");
    assert_eq!(at("./kit.mjs", &[folder, script, file]), "app/kit.mts");
    assert_eq!(at("./kit.js", &[folder, script]), "Unresolved(MissingModule)");
    assert_eq!(at("../app", &[("app/index.ts", RUN)]), "app/index.ts");
    // The manifest in a folder names another file than the index.
    let main = |manifest| [folder, ("app/kit/main.ts", RUN), ("app/kit/package.json", manifest)];
    assert_eq!(at("./kit", &main(r#"{ "main": "./main" }"#)), "app/kit/main.ts");
    assert_eq!(at("./kit", &main(r#"{ "main": "./none.js" }"#)), "app/kit/index.ts");
    assert_eq!(at("./kit", &main(r#"{ "main": "." }"#)), "app/kit/index.ts");
    assert_eq!(at("./kit", &main(UNREAD)), "Unresolved(MissingModule)");
    // A file with an end that only a config knows can be code. An image is none.
    assert_eq!(at("../ignored/kit.tsq", &[("ignored/kit.tsq", RUN)]), "Unresolved(Unsupported)");
    assert_eq!(at("../ignored/kit.svg", &[("ignored/kit.svg", "")]), "External");
    // One that nobody lists can stand before the listed one, but not a description of the script that is there.
    let ignored = |others: &[(&str, &str)]| at("../ignored/kit", others);
    let index = ("ignored/kit/index.ts", RUN);
    assert_eq!(ignored(&[index]), "Unresolved(Unsupported)");
    let near = |others: &[(&str, &str)]| {
        let files = [&[("web/user.js", "import { run } from '../app/kit'\nrun()\n")], others].concat();
        ask(&Fixture::new(&files).now(), "web/user.js", files[0].1, "|run()").join(", ")
    };
    assert_eq!(near(&[("app/kit.js", RUN)]), "app/kit.js:1:17 run");
}

/// `export` and `from` can stand on lines of their own. Nothing else moves, so the places behind them are right as well.
#[test]
fn an_export_can_stand_on_several_lines() {
    let user = "import { run } from './kit'\nrun()\n";
    let at = |kit: &str| meant(&[("app/deep.ts", RUN), ("app/kit.ts", kit)], user, "|run()");
    let deep = "app/deep.ts:1:17 run";
    assert_eq!(at("export\n{\nrun\n}\nfrom './deep'\n"), deep);
    assert_eq!(at("export { run }\r\n  from './deep'\r\n"), deep);
    assert_eq!(at("export\n\nfunction run() {}\n"), "app/kit.ts:3:10 run");
    assert_eq!(at("export\n{ run }\nfunction run() {}\n"), "app/kit.ts:3:10 run");
    // A comment ends with its line, and what stands in a string is no code.
    assert_eq!(at("// export\nfunction run() {}\n"), "Unresolved(UnknownName)");
    assert_eq!(at("const text = `\nexport\n`\nfunction run() {}\n"), "Unresolved(UnknownName)");
}

/// A package can have a file for each way of loading. The importing file and the config of the compiler say which way an
/// `import` is compiled to. Where neither does, both files count.
#[test]
fn a_package_has_a_file_for_each_way_of_loading() {
    let kit = r#"{ "name": "kit", "type": "module", "exports": { "import": "./esm.mjs", "require": "./cjs.cjs" } }"#;
    let host = r#"{ "name": "kit", "exports": { "node": "./cjs.cjs", "import": "./esm.mjs" } }"#;
    let old = r#"{ "name": "kit", "main": "./cjs.cjs", "exports": "./esm.mjs" }"#;
    let (esm, cjs) = ("kit/esm.mts:1:17 run", "kit/cjs.cts:1:17 run");
    let both = |first: &str, second: &str| format!("{first} + {second}");
    let clause = "import { run } from 'kit'\nrun()\n";
    let call = "async function go() { const kit = await import('kit'); kit.run() }\n";
    let at = |kit: &str, path: &str, user: &str, options: &str, own: &str| {
        let config = format!("{{ \"compilerOptions\": {{ {options} }} }}");
        let files = [
            ("kit/package.json", kit),
            ("kit/esm.mts", RUN),
            ("kit/cjs.cts", RUN),
            ("node_modules", "/p/kit"),
            ("tsconfig.json", &config),
            ("app/package.json", own),
            (path, user),
        ];
        ask(&Fixture::new(&files).now(), path, user, "|run()").join(", ")
    };
    let (node, bundler, commonjs) =
        (r#""module": "NodeNext""#, r#""moduleResolution": "bundler""#, r#""module": "commonjs""#);
    for options in ["", node, bundler] {
        assert_eq!(at(kit, "app/user.cts", clause, options, "{}"), cjs, "{options}");
        assert_eq!(at(kit, "app/user.mts", clause, options, "{}"), esm, "{options}");
        assert_eq!(at(kit, "app/user.ts", clause, options, r#"{ "type": "module" }"#), esm, "{options}");
    }
    assert_eq!(at(kit, "app/user.ts", clause, node, "{}"), cjs);
    assert_eq!(at(kit, "app/user.ts", clause, bundler, "{}"), esm);
    assert_eq!(at(kit, "app/user.ts", clause, "", "{}"), both(esm, cjs));
    assert_eq!(at(kit, "app/user.ts", clause, node, UNREAD), both(esm, cjs));
    assert_eq!(at(kit, "app/user.cts", call, node, "{}"), esm);
    assert_eq!(at(kit, "app/user.cts", call, "", "{}"), both(esm, cjs));
    // A bundler asks for `node` only when it builds for a server.
    assert_eq!(at(host, "app/user.mts", clause, node, "{}"), both(cjs, esm));
    assert_eq!(at(host, "app/user.mts", clause, bundler, "{}"), both(esm, cjs));
    // The old way of the compiler knows no `exports`, and a program follows them.
    assert_eq!(at(old, "app/user.ts", clause, commonjs, "{}"), both(cjs, esm));
    assert_eq!(at(old, "app/user.ts", clause, node, "{}"), esm);
}

#[test]
fn a_mapping_of_the_compiler_leads_into_the_project() {
    let by_name = |name: &str, config: &str, others: &[(&str, &str)]| {
        let own = [("src/kit/run.ts", RUN), ("lib/run.ts", RUN), ("app/tsconfig.json", config)];
        meant(&[&own[..], others].concat(), &format!("import {{ run }} from '{name}'\nrun()\n"), "|run()")
    };
    let with = |config: &str, others: &[(&str, &str)]| by_name("@/kit/run", config, others);
    let mapped = r#"{ "compilerOptions": { "baseUrl": "..", "paths": { "@/*": ["ignored/*", "src/*"] } } }"#;
    assert_eq!(with(mapped, &[]), "src/kit/run.ts:1:17 run");
    // A file at an earlier place counts, also one that nobody lists.
    assert_eq!(with(mapped, &[("ignored/kit/run.ts", RUN)]), "Unresolved(Unsupported)");
    assert_eq!(with(mapped, &[("ignored/kit/run/index.js", RUN)]), "Unresolved(Unsupported)");
    // Without a base the places count from the config, and the longest text before the star wins.
    let nearest = r#"{ "compilerOptions": { "paths": { "@/*": ["../src/*"], "@/kit/*": ["../lib/*"], } } } // end"#;
    assert_eq!(with(nearest, &[]), "lib/run.ts:1:17 run");
    let base = ("tsconfig.base.json", r#"{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }"#);
    let extends = r#"{ "extends": "../tsconfig.base.json" }"#;
    assert_eq!(with(extends, &[base]), "src/kit/run.ts:1:17 run");
    let base_only = [("src/kit/run.ts", RUN), ("tsconfig.json", r#"{ "compilerOptions": { "baseUrl": "./src" } }"#)];
    assert_eq!(meant(&base_only, "import { run } from 'kit/run'\nrun()\n", "|run()"), "src/kit/run.ts:1:17 run");
    // The mappings of a base count for nothing beside own ones, but they say that the name is no package.
    let replaced = r#"{ "extends": "../tsconfig.base.json", "compilerOptions": { "paths": { "~/*": ["./*"] } } }"#;
    assert_eq!(with(replaced, &[base]), "Unresolved(MissingModule)");
    // Another tool can map a name that no package can have.
    let other = "{ \"compilerOptions\": { \"paths\": { \"~/*\": [\"./*\"] } } }";
    assert_eq!(with(other, &[base]), "Unresolved(MissingModule)");
    assert_eq!(by_name("@a/kit/run", other, &[base]), "External");
    // Nobody knows what a config says that is broken, or whose base is not there.
    assert_eq!(with("{ \"compilerOptions\": ", &[]), "Unresolved(MissingModule)");
    assert_eq!(with(extends, &[]), "Unresolved(MissingModule)");
    // One of a package that is not installed can map a name that no manifest asks for.
    let outside = r#"{ "extends": "@outside/config" }"#;
    assert_eq!(by_name("@a/kit/run", outside, &[]), "Unresolved(MissingModule)");
    let asking = ("package.json", r#"{ "devDependencies": { "@a/kit": "1" } }"#);
    assert_eq!(by_name("@a/kit/run", outside, &[asking]), "External");
    // Without a config, a path of the project is no package.
    let plain = [("lib/run.ts", RUN), ("app/user.ts", "")];
    assert_eq!(meant(&plain, "import { run } from 'lib/run'\nrun()\n", "|run()"), "Unresolved(MissingModule)");
    assert_eq!(meant(&plain, "import { run } from 'other/run'\nrun()\n", "|run()"), "External");
    // A mapping for every name says nothing about one that it does not lead to.
    assert_eq!(by_name("kit", r#"{ "compilerOptions": { "paths": { "*": ["./types/*"] } } }"#, &[]), "External");
}

#[test]
fn a_package_leads_where_its_manifest_says() {
    let with = |manifest: &str, from: &str, others: &[(&str, &str)]| {
        let own = [("kit/package.json", manifest), ("kit/src/run.ts", RUN), ("kit/main.ts", RUN), ("kit/old.ts", RUN)];
        let user = ("app/package.json", r#"{ "type": "module" }"#);
        meant(&[&own[..], &[user], others].concat(), &format!("import {{ run }} from '{from}'\nrun()\n"), "|run()")
    };
    let linked = ("node_modules", "/p/kit");
    let exports = r#"{ "name": "@a/kit", "main": "./old.js", "exports": {
        ".": { "browser": "./none.js", "import": "./main.js", "default": "./old.js" }, "./*": "./src/*.ts", "./own": null } }"#;
    assert_eq!(with(exports, "@a/kit", &[linked]), "kit/main.ts:1:17 run");
    assert_eq!(with(exports, "@a/kit/run", &[linked]), "kit/src/run.ts:1:17 run");
    assert_eq!(with(exports, "@a/kit/own", &[linked]), "Unresolved(MissingModule)");
    assert_eq!(with(exports, "@a/kitten", &[linked]), "Unresolved(MissingModule)");
    // Without a link nobody can import it, but the name is there.
    assert_eq!(with(exports, "@a/kit", &[]), "Unresolved(MissingModule)");
    let condition = r#"{ "name": "kit", "exports": { ".": { "source": "./src/run.ts", "import": "./main.js" } } }"#;
    let config = ("tsconfig.json", r#"{ "compilerOptions": { "customConditions": ["source"] } }"#);
    // Some builds ask for `source`, so a name means something in both files. The compiler takes what its config asks for.
    let (main, source) = ("kit/main.ts:1:17 run", "kit/src/run.ts:1:17 run");
    assert_eq!(with(condition, "kit", &[linked]), format!("{main} + {source}"));
    assert_eq!(with(condition, "kit", &[linked, config]), format!("{source} + {main}"));
    let old = r#"{ "name": "kit", "main": "old.js" }"#;
    assert_eq!(with(old, "kit", &[linked]), "kit/old.ts:1:17 run");
    assert_eq!(with(old, "kit/src/run", &[linked]), "kit/src/run.ts:1:17 run");
    // A dependency on a folder of the project that no manifest of the project names.
    let app = (
        "app/package.json",
        r##"{ "dependencies": { "local": "file:../kit" }, "imports": { "#run": "../kit/main.ts" } }"##,
    );
    assert_eq!(with("{}", "local", &[app]), "Unresolved(MissingModule)");
    assert_eq!(with("{}", "other", &[app]), "Unresolved(MissingModule)");
    // A name that a manifest asks for, or that Node has, is one of a package. Another tool can map every other one.
    let asking = ("app/package.json", r#"{ "dependencies": { "@a/one": "1", "@types/two": "2" } }"#);
    for (from, is_outside) in [
        ("@a/one/part", true),
        ("two", true),
        ("fs/promises", true),
        ("bun:test", true),
        ("src/run", false),
        ("@/run", false),
    ] {
        let expected = if is_outside { "External" } else { "Unresolved(MissingModule)" };
        assert_eq!(with("{}", from, &[asking]), expected, "{from}");
    }
    assert_eq!(with("{}", "#run", &[app]), "kit/main.ts:1:17 run");
    assert_eq!(with("{ \"name\": ", "kit", &[]), "Unresolved(MissingModule)");
    // One that nobody may read can have any name.
    assert_eq!(with(UNREAD, "kit", &[]), "Unresolved(MissingModule)");
}

/// A name behind an import that leads each build to a file of its own means something in every one of them, so it stands
/// in both lists and takes no new name.
#[test]
fn an_import_can_lead_every_build_to_another_file() {
    let (web, node) = ("export function run() {}\n", "export function run() {}\nexport function only() {}\n");
    let uses = |others: &[(&str, &str)], user: &str| {
        let files = [&[("app/web.js", web), ("app/node.js", node), ("app/user.js", user)], others].concat();
        let now = Fixture::new(&files).now();
        let shown = ask(&now, "app/user.js", user, ".|run()").first().cloned().unwrap_or_default();
        let of = |path: &str, text: &str| uses_of(&now, path, text, "|run", Purpose::Rename).join(", ");
        (shown, of("app/node.js", node), of("app/web.js", web))
    };
    let both = "app/node.js:1:17 run + app/web.js:1:17 run";
    let twice = "SharedToken app/user.js";
    let user = "import * as kit from '#kit'\nkit.run()\n";
    let map = |map: &str| format!("{{ \"type\": \"module\", \"imports\": {{ \"#kit\": {map} }} }}");
    let with = |text: &str, user: &str| uses(&[("app/package.json", &map(text))], user);
    for text in [
        r#"{ "browser": "./web.js", "default": "./node.js" }"#,
        r#"{ "node": { "import": "./node.js" }, "default": "./web.js" }"#,
        r#"[{ "worker": "./web.js" }, "./node.js"]"#,
    ] {
        let (shown, node, web) = with(text, user);
        assert_eq!(shown, both, "{text}");
        for list in [node, web] {
            assert_eq!(list, format!("app/user.js:2:5 run, {twice}:2:5 run"), "{text}");
        }
    }
    // Whoever uses the module as a value can need each name of both files by its key.
    let (_, node_list, web_list) =
        with(r#"{ "browser": "./web.js", "default": "./node.js" }"#, &format!("{user}use(kit)\n"));
    assert!(node_list.contains("HandedOn app/user.js") && web_list.contains("HandedOn app/user.js"));
    // The other way of loading, a file that is not there and the same file twice are no other builds.
    let one = ("app/node.js:1:17 run".to_string(), "app/user.js:2:5 run".to_string(), String::new());
    for text in [
        r#"{ "require": "./web.js", "default": "./node.js" }"#,
        r#"{ "browser": "./none.js", "default": "./node.js" }"#,
        r#"{ "browser": "./node.js", "import": "./node.js", "default": "./web.js" }"#,
    ] {
        assert_eq!(with(text, user), one, "{text}");
    }
    // A build can get a file of another package, or none that has the name.
    let (shown, node_list, _) = with(r#"{ "browser": "outside", "default": "./node.js" }"#, user);
    assert_eq!((shown.as_str(), node_list.contains(twice)), ("app/node.js:1:17 run + External", true));
    let only = "import { only } from '#kit'\nonly()\n";
    let files = [("app/package.json", map(r#"{ "browser": "./web.js", "default": "./node.js" }"#))];
    let files = [("app/web.js", web), ("app/node.js", node), ("app/user.js", only), (files[0].0, files[0].1.as_str())];
    assert_eq!(
        uses_of(&Fixture::new(&files).now(), "app/node.js", node, "|only", Purpose::Rename),
        ["app/user.js:1:10 only", "app/user.js:2:1 only"]
    );
    // Bundlers for browsers read an older field, and a program runs the script beside a declaration file.
    let user = "import * as kit from './node'\nkit.run()\n";
    let browser = ("app/package.json", r#"{ "browser": { "./node": "./web" } }"#);
    assert_eq!(uses(&[browser], user).0, both);
    let declared = [("app/node.d.ts", "export function run(): void\n")];
    assert_eq!(uses(&declared, user).0, "app/node.d.ts:1:17 run + app/node.js:1:17 run");
}

/// `moduleSuffixes` puts a text before the end of each file that a path can stand for. The compiler takes the first file
/// that is there. A build for another platform takes another one, so no rename of one of them is safe.
#[test]
fn a_config_can_put_a_suffix_before_the_end_of_a_file() {
    let config = r#"{ "compilerOptions": { "moduleSuffixes": [".web", ""], "paths": { "@/*": ["./app/*"] } } }"#;
    let at = |config: &str, files: &[&str], from: &str| {
        let files: Vec<_> = files.iter().map(|path| (*path, RUN)).chain([("tsconfig.json", config)]).collect();
        meant(&files, &format!("import {{ run }} from '{from}'\nrun()\n"), "|run()").replace(":1:17 run", "")
    };
    let (plain, web, missing) = ("app/kit.ts", "app/kit.web.ts", "Unresolved(MissingModule)");
    for from in ["./kit", "./kit.js", "@/kit"] {
        assert_eq!(at(config, &[plain, web], from), format!("{web} + {plain}"), "{from}");
        assert_eq!(at(config, &[plain], from), plain, "{from}");
        assert_eq!(at(config, &[web], from), web, "{from}");
    }
    // All suffixes come before the next extension, and a folder has none.
    assert_eq!(at(config, &["app/kit.web.tsx", plain], "./kit"), plain);
    assert_eq!(at(config, &["app/kit.tsx", web], "./kit"), format!("{web} + app/kit.tsx"));
    let folder = ["app/kit/index.web.ts", "app/kit/index.ts"];
    assert_eq!(at(config, &folder, "./kit"), folder.join(" + "));
    assert_eq!(at(config, &["app/kit.web/index.ts"], "./kit"), missing);
    assert_eq!(at(&config.replace(", \"\"", ""), &[plain], "./kit"), missing);
    assert_eq!(at("{}", &[plain, web], "./kit"), plain);
    // A manifest that names a source means that file, and a script stands for whatever compiles to it.
    let named = |manifest: &str, from: &str, resolution: &str| {
        let config = config.replace(r#""paths""#, &format!(r#"{resolution}"paths""#));
        let files = [(plain, RUN), (web, RUN), ("app/package.json", manifest), ("tsconfig.json", &config)];
        meant(&files, &format!("import {{ run }} from '{from}'\nrun()\n"), "|run()").replace(":1:17 run", "")
    };
    let bundler = r#""moduleResolution": "bundler", "#;
    for (end, expected) in [("ts", plain.to_string()), ("js", format!("{web} + {plain}"))] {
        for (key, from) in [("exports", "kit"), ("imports", "#kit")] {
            let map = if key == "exports" { ".".into() } else { from };
            let manifest = format!(r#"{{ "name": "kit", "{key}": {{ "{map}": "./kit.{end}" }} }}"#);
            assert_eq!(named(&manifest, from, bundler), expected, "{manifest}");
        }
        assert_eq!(named(&format!(r#"{{ "main": "./kit.{end}" }}"#), ".", bundler), expected, "{end}");
    }
    let source = r##"{ "imports": { "#kit": "./kit.ts" } }"##;
    assert_eq!(named(source, "#kit", ""), format!("{plain} + {web}"));
    let user = "import { run } from './kit'\nrun()\n";
    let mut project = Fixture::new(&[(plain, RUN), (web, RUN), ("app/user.ts", user), ("tsconfig.json", config)]);
    for path in [plain, web] {
        let uses = uses_of(&project.now(), path, RUN, "|run", Purpose::Rename);
        assert!(uses.contains(&"SharedToken app/user.ts:2:1 run".to_string()), "{path} {uses:?}");
    }
    let mut after = |path: &str, text: Option<&str>| {
        project.edit(path, text);
        let now = project.now();
        assert_eq!(everything(&now), everything(&project.fresh()));
        ask(&now, "app/user.ts", user, "|run()").join(", ").replace(":1:17 run", "")
    };
    // A nearer config can take the list back, and a base can give it.
    assert_eq!(after("app/tsconfig.json", Some(r#"{ "extends": "../tsconfig.json" }"#)), format!("{web} + {plain}"));
    let none = r#"{ "extends": "../tsconfig.json", "compilerOptions": { "moduleSuffixes": [] } }"#;
    assert_eq!(after("app/tsconfig.json", Some(none)), plain);
    assert_eq!(after("app/tsconfig.json", None), format!("{web} + {plain}"));
    assert_eq!(after("tsconfig.json", Some("{}")), plain);
    assert_eq!(after("tsconfig.json", Some(config)), format!("{web} + {plain}"));
    assert_eq!(after(web, None), plain);
    assert_eq!(after(web, Some(RUN)), format!("{web} + {plain}"));
    // A suffixed file that nobody lists is looked for as well, and so is one with a written end.
    let user = "import { run } from './ignored/kit'\nimport data from './ignored/data.json'\nrun(); data\n";
    let unlisted = [("ignored/kit.web.ts", UNREAD), ("ignored/kit.ts", UNREAD), ("ignored/data.web.json", "{}")];
    let now = Fixture::new(&[&unlisted[..], &[("user.ts", user), ("tsconfig.json", config)]].concat()).now();
    let beside: BTreeSet<_> =
        now.unlisted().iter().map(|file| now.file(*file).path["/p/".len()..].to_string()).collect();
    assert_eq!(beside, unlisted.map(|(path, _)| path.to_string()).into());
}

#[test]
fn a_package_can_import_itself_and_differ_by_the_way_it_is_loaded() {
    let exports = r#""name": "app", "exports": { ".": { "require": "./old.js", "default": "./new.js" } }"#;
    let manifest = format!("{{ \"type\": \"module\", {exports} }}");
    let files = [("app/package.json", manifest.as_str()), ("app/old.js", "exports.run = 1\n"), ("app/new.js", RUN)];
    assert_eq!(meant(&files, "import { run } from 'app'\nrun()\n", "|run()"), "app/new.js:1:17 run");
    assert_eq!(meant(&files, "const { run } = require('app')\nrun()\n", "|run()"), "app/old.js:1:9 run");
}

#[test]
fn a_required_module_is_bound_like_an_imported_one() {
    let lib = [("app/lib.js", "exports.run = function () {}\nexports.size = 1\n")];
    let at = |user: &str| meant(&lib, user, "|run)");
    let run = "app/lib.js:1:9 run";
    assert_eq!(at("const lib = require('./lib')\nuse(lib.run)\n"), run);
    assert_eq!(at("const { size, run } = require('./lib')\nuse(run)\n"), run);
    assert_eq!(at("const { run: go } = require('./lib')\nuse(go, go.run)\n"), "External");
    assert_eq!(at("const run = require('./lib').run\nuse(run)\n"), run);
    assert_eq!(at("const { size, ...rest } = require('./lib')\nuse(rest.run)\n"), run);
    assert_eq!(at("use(require('./lib').run)\n"), run);
    assert_eq!(at("async function go() { const lib = await import('./lib'); use(lib.run) }\n"), run);
    // The first function gets what the promise holds, and another promise holds something else.
    assert_eq!(at("import('./lib').then((lib) => use(lib.run))\n"), run);
    assert_eq!(at("import('./lib').then(({ size, ...rest }) => use(rest.run))\n"), run);
    for other in ["import('./lib').then(go, (lib) => use(lib.run))\n", "lib.then((lib) => use(lib.run))\n"] {
        assert_eq!(at(other), "Unresolved(UnknownReceiver)", "{other}");
    }
    // The name is known in the function only.
    assert_eq!(at("function go() { const { run } = require('./lib') }\nuse(run)\n"), "External");
    // Nobody knows what a name stands for that gets another value. An `import` is never set again.
    assert_eq!(at("let run = require('./lib').run\nrun = 1\nuse(run)\n"), "Ambiguous(SeveralMembers)");
    assert_eq!(at("import { run } from './lib'\nfor (run of []) {}\nuse(run)\n"), run);
}

/// The names of such a file are global, whatever a block for another module in it imports and exports.
#[test]
fn a_block_for_a_module_does_not_make_its_file_one() {
    let block =
        "declare module 'kit' {\n  import type { Mail } from './mail'\n  const it: Mail\n  export default it\n}\n";
    let globals = format!("declare const flag: boolean\n{block}");
    let user = "import './mail'\nflag\n";
    let now =
        Fixture::new(&[("globals.d.ts", &globals), ("mail.ts", "export type Mail = 1\n"), ("user.ts", user)]).now();
    assert_eq!(ask(&now, "user.ts", user, "|flag"), ["globals.d.ts:1:15 flag"]);
    assert_eq!(uses_of(&now, "globals.d.ts", &globals, "|flag", Purpose::Read), ["user.ts:2:1 flag"]);
}

#[test]
fn a_script_module_hands_out_what_its_syntax_proves() {
    let at = |lib: &str, name: &str| {
        let user = format!("const lib = require('./lib')\nuse(lib.{name})\n");
        meant(&[("app/lib.js", lib), ("app/other.js", RUN)], &user, &format!("lib.|{name}"))
    };
    let object = "function run() {}\nmodule.exports = { run, size: 1, go() {}, ...require('./other') }\n";
    assert_eq!(at(object, "run"), "app/lib.js:1:10 run");
    assert_eq!(at(object, "size"), "app/lib.js:2:25 size");
    assert_eq!(at(object, "go"), "app/lib.js:2:34 go");
    assert_eq!(at("module.exports = { ...require('./other') }\n", "run"), "app/other.js:1:17 run");
    assert_eq!(at("function go() {}\nexports.run = exports.go = go\n", "run"), "app/lib.js:1:10 go");
    assert_eq!(at("exports.run = void 0\nfunction run() {}\nexports.run = run\n", "run"), "app/lib.js:2:10 run");
    assert_eq!(at("exports['run'] = 1\n", "run"), "app/lib.js:1:10 run");
    assert_eq!(at("exports.run = class Job {}\n", "run"), "app/lib.js:1:21 Job");
    assert_eq!(at("exports.run = require('./other').run\n", "run"), "app/lib.js:1:9 run");
    assert_eq!(at("module.exports = require('./other')\n", "run"), "app/other.js:1:17 run");
    // A copy is a property of its own, and what stands behind it is still known.
    for copy in ["exports.Job = require('./job').Job", "module.exports = { Job: require('./job').Job }"] {
        let files = [("app/lib.js", copy), ("app/job.js", "exports.Job = class Job { run() {} }\n")];
        let user = "const { Job } = require('./lib')\nnew Job().run()\n";
        assert_eq!(meant(&files, user, "new |Job"), format!("app/lib.js:1:{} Job", copy.find("Job").unwrap() + 1));
        assert_eq!(meant(&files, user, ".|run()"), "app/job.js:1:27 run", "{copy}");
    }
    // A function that is the module has the names that are added to it.
    for value in ["go", "function () {}", "() => 1"] {
        let both = format!("function go() {{}}\nmodule.exports = {value}\nmodule.exports.run = 1\n");
        assert_eq!(at(&both, "run"), "app/lib.js:3:16 run", "{value}");
    }
    assert_eq!(at("if (typeof module === 'object') { module.exports = { run: 1 } }\n", "run"), "app/lib.js:1:54 run");
    // The one value of a module can be an object with members of its own.
    let value = [("app/lib.js", "class Job { run() {} }\nmodule.exports = new Job()\n")];
    assert_eq!(meant(&value, "const { run } = require('./lib')\nuse(run)\n", "|run)"), "app/lib.js:1:13 run");
    let default = [("app/lib.js", "class Job { run() {} }\nexport default new Job()\n")];
    assert_eq!(meant(&default, "import job from './lib'\njob.run()\n", ".|run()"), "app/lib.js:1:13 run");
    // Any file can give a property of it another value.
    let member = [("app/lib.js", "class Job { run() {} }\nexports.job = new Job()\n")];
    assert_eq!(
        meant(&member, "const lib = require('./lib')\nlib.job.run()\n", ".|run()"),
        "Unresolved(UnknownReceiver)"
    );
    // `exports` of its own is not the module's.
    for own in ["function go(exports) { exports.run = 1 }\n", "const exports = {}\nexports.run = 1\n"] {
        assert_eq!(at(own, "run"), "Unresolved(UnknownName)", "{own}");
        let loader = format!("const require = createRequire(__filename)\n{own}");
        assert_eq!(at(&loader, "run"), "Unresolved(UnknownName)", "{loader}");
    }
    // The name can be a variable of the function.
    let inner = "function go() { exports.run = run; function run() {} }\nfunction run() {}\n";
    assert_eq!(at(inner, "run"), "app/lib.js:1:45 run");
    // Which of two values the module has depends on the way through the program.
    assert_eq!(at("module.exports = { run: 1 }\nmodule.exports = go()\n", "run"), "Unresolved(UnknownReceiver)");
}

/// Old modules stand in a function, which keeps their names from the browser's. What they export is found as if it was not
/// there, also after an edit inside of it.
#[test]
fn a_function_around_a_module_hides_nothing_that_it_exports() {
    let user = "const kit = require('./lib')\nkit.run()\nconst { run } = kit\nrun()\nuse(kit)\n";
    let mut project = Fixture::new(&[("lib.js", ""), ("user.js", user)]);
    let mut said = |lib: String| {
        let now = project.edit("lib.js", Some(&lib));
        assert_eq!(everything(&now), everything(&project.fresh()), "{lib}");
        let uses = uses_of(&now, "lib.js", &lib, &lib.replacen("run", "|run", 1), Purpose::Rename);
        (ask(&now, "user.js", user, "|kit ="), ask(&now, "user.js", user, ".|run"), uses)
    };
    for module in [
        "class Kit { run() {} }\nmodule.exports = new Kit()",
        "class Kit { go() {} run() {} }\nmodule.exports = new Kit()",
        "class Base { run() {} }\nclass Kit extends Base {}\nconst kit = new Kit()\nmodule.exports = kit",
        "const kit = { run() {} }\nmodule.exports = kit",
        "const run = () => 1\nmodule.exports = { run }",
        "function kit() {}\nmodule.exports = kit\nmodule.exports.run = () => 1",
        "function run() {}\nexports.run = run",
        "var run = () => 1\nvar run = () => 2\nexports.run = run",
    ] {
        let plain = said(format!("\n{module}\n"));
        assert!(plain.1[0].starts_with("lib.js:"), "{plain:?}");
        for (before, after) in [
            ("(function () {", "})()"),
            ("(() => {", "})()"),
            ("!function () {", "}.call(this)"),
            ("if (typeof module === 'object') {", "}"),
            ("define((require, exports, module) => {", "})"),
            ("(function (make) { make(module, exports) })(function (module, exports) {", "})"),
        ] {
            assert_eq!(said(format!("{before}\n{module}\n{after}\n")), plain, "{before} {module}");
        }
    }
}

/// Every file sees the names at the top of a script, and none that a function in it keeps, although an export leads there.
#[test]
fn a_function_in_a_script_shares_no_name_with_other_files() {
    let lib = "(() => { function run() {} module.exports = run })()\n";
    let now = Fixture::new(&[("lib.ts", lib), ("user.ts", "run()\n")]).now();
    assert_eq!(ask(&now, "user.ts", "run()\n", "|run"), ["External"]);
}

/// A `require` that the file declares loads whatever it was written for.
#[test]
fn a_loader_of_the_file_itself_leads_nowhere() {
    let lib = [("app/lib.js", "exports.run = function () {}\n")];
    let at = |user: &str| meant(&lib, user, "|run()");
    let load = "const kit = require('./lib')\nkit.run()\n";
    let run = "app/lib.js:1:9 run";
    for own in [
        format!("function go(require) {{ {load} }}\n"),
        format!("function go() {{ const require = make(); {load} }}\n"),
        format!("const require = createRequire('/elsewhere')\n{load}"),
        format!("{load}function require() {{}}\n"),
        "function go() { const { run } = require('./lib'); run()\nfunction require() {} }\n".to_string(),
        format!("define('app', function (require) {{ return (require) => {{ {load} }} }})\n"),
    ] {
        assert!(at(&own).contains("Un") || at(&own).contains("Ambiguous"), "{own} {}", at(&own));
    }
    for same in [
        format!("const require = createRequire(import.meta.url)\n{load}"),
        format!("const require = Module.createRequire(__filename)\n{load}"),
        format!("define(function (require, exports) {{ {load} }})\n"),
        format!("function other(require) {{}}\n{load}"),
        format!("{load}function other(require) {{ require() }}\n"),
    ] {
        assert_eq!(at(&same), run, "{same}");
    }
}

/// Everything that a file can export unseen keeps the lists of its names open.
#[test]
fn an_export_that_nobody_follows_leaves_lists_open() {
    let user = "const lib = require('./lib')\nlib.run()\n";
    let uses = |rest: &str| {
        // The first export makes the file a module, so its other names are its own.
        let lib = format!("function run() {{}}\nexports.other = null\n{rest}");
        let now = Fixture::new(&[("lib.js", &lib), ("user.js", user)]).now();
        uses_of(&now, "lib.js", &lib, "|run", Purpose::Read)
    };
    assert_eq!(uses(""), [""; 0]);
    for rest in
        ["exports[key] = run\n", "add(exports)\n", "module.exports = 1\nmodule.exports = 2\n", "exports = make()\n"]
    {
        let found = uses(rest);
        assert!(found.iter().any(|line| line.starts_with("OpenUse")), "{rest} {found:?}");
    }
}

/// What an assignment exports although the files that load the module do not lead back to it has uses that no list shows.
#[test]
fn an_export_that_does_not_lead_back_leaves_its_list_open() {
    let user = "const Job = require('./lib')\nnew Job()\nconst { run } = require('./lib')\nrun()\n";
    let doubt = "UnresolvedImport lib.js";
    let uses = |marked: &str| {
        let lib = marked.replacen('|', "", 1);
        let now = Fixture::new(&[("lib.js", &lib), ("user.js", user)]).now();
        uses_of(&now, "lib.js", &lib, marked, Purpose::Read)
    };
    for lib in [
        // Two functions that each set it.
        "(() => { class |Job {} module.exports = Job })()\n(() => { class Job {} module.exports = Job })()\n",
        "(() => { function run() {} exports.run = run })()\n(() => { function |run() {} exports.run = run })()\n",
        // A name that an exported expression reads.
        "function set() { function |Job() {} module.exports = new Job() }\nset()\n",
        "function set(|run) { exports.run = run.bind(null) }\nset(() => {})\n",
        "class |Job {}\nmodule.exports = now ? Job : null\n",
        "class |Job {}\nmodule.exports = (Job)\n",
        // One of two values, of which the other one is found.
        "class |Job {}\nclass Task {}\nif (now) module.exports = Job\nelse module.exports = Task\n",
        "function run() {}\nfunction |go() {}\nexports.run = run\nif (now) exports.run = go\n",
        "function |go() {}\nmodule.exports = { run: 1 }\nmodule.exports.run = go\n",
        "exports.run = 1\nexports.|run = 2\n",
    ] {
        assert!(uses(lib).iter().any(|line| line == doubt), "{lib}");
    }
    // The own name of a function that is a value. Others find it at the export.
    for (lib, export) in
        [("exports.run = function |run() {}\n", "1:9 run"), ("module.exports = function* |Job() {}\n", "1:1 exports")]
    {
        assert_eq!(uses(lib), [format!("OpenUse(SeveralMembers) lib.js:{export}")], "{lib}");
    }
    let whole = ["user.js:1:7 Job", "user.js:2:5 Job"];
    let named = ["user.js:3:9 run", "user.js:4:1 run"];
    // So does one that only the function or the block knows.
    for (lib, end) in [
        ("function set() { class |Job {} module.exports = Job }\nset()\n", "1:48"),
        ("if (typeof module === 'object') { class |Job {} exports = module.exports = Job }\n", "1:75"),
        ("function set(|Job) { module.exports = Job }\nset(class {})\n", "1:38"),
        ("(function () { const |Job = class {}; module.exports = Job }).call(this)\n", "1:55"),
    ] {
        assert_eq!(uses(lib), [&format!("lib.js:{end} Job"), whole[0], whole[1]], "{lib}");
    }
    // A name of the module that a function or a block exports leads back.
    let found = uses("class |Job {}\nfunction set() { module.exports = Job }\nset()\n");
    assert_eq!(found, ["lib.js:2:35 Job", whole[0], whole[1]]);
    let found = uses("var |run = go()\nif (typeof run === 'function') { exports.run = run }\n");
    assert_eq!(found, ["lib.js:2:12 run", "lib.js:2:42 run", "lib.js:2:48 run", named[0], named[1]]);
    // Of two values nobody knows which one counts, unless both are the same.
    let found = uses("function |run() {}\nfunction go() {}\nexports.run = run\nexports.run = go\n");
    let open = named.map(|line| format!("OpenUse(SeveralMembers) {line}"));
    assert_eq!(found, ["lib.js:3:9 run", "lib.js:3:15 run", &open[0], &open[1]]);
    let found = uses("function |run() {}\nexports.run = run\nif (now) exports.run = run\n");
    assert_eq!(found[found.len() - 2..], named);
    // An object of a class of the module is not the class, and what a function in the expression reads stays there.
    assert_eq!(uses("class |Job {}\nmodule.exports = new Job()\n"), ["lib.js:2:22 Job"]);
    assert_eq!(uses("(() => { class |Job {} module.exports = new Job() })()\n"), ["lib.js:1:44 Job"]);
    assert_eq!(uses("(() => { let |size = 1; module.exports = make(() => size) })()\n"), ["lib.js:1:52 size"]);
    // What a function that is a value holds is its own.
    assert_eq!(uses("exports.run = function () { let |go = 1; go }\n"), ["lib.js:1:41 go"]);
}

#[test]
fn a_value_without_a_name_is_declared_where_it_is_exported() {
    let at = |lib: &str, quote: &str| {
        let user = "import it from './lib'\nit(new it().run)\n";
        meant(&[("app/lib.ts", lib)], user, quote)
    };
    assert_eq!(at("export default function () {}\n", "|it("), "app/lib.ts:1:1 default");
    assert_eq!(at("/** Does it. */\nexport default 5\n", "|it("), "app/lib.ts:2:1 default");
    assert_eq!(at("export default class { run() {} }\n", ").|run"), "app/lib.ts:1:24 run");
    assert_eq!(at("export = class { run() {} }\n", ").|run"), "app/lib.ts:1:18 run");
    assert_eq!(at("export default class Job { run() {} }\n", "|it("), "app/lib.ts:1:22 Job");
    let lib = "module.exports = class Job { static make() { return new Job().run() } run() {} }\n";
    let now = Fixture::new(&[("lib.js", lib), ("user.js", "const it = require('./lib')\nnew it().run()\n")]).now();
    assert_eq!(ask(&now, "lib.js", lib, "new |Job"), ["lib.js:1:24 Job"]);
    let uses = uses_of(&now, "lib.js", lib, "class |Job", Purpose::Read);
    assert_eq!(uses, ["lib.js:1:57 Job", "user.js:1:7 it", "user.js:2:5 it"]);
    assert_eq!(uses_of(&now, "lib.js", lib, "} |run", Purpose::Read), ["lib.js:1:63 run", "user.js:2:10 run"]);
    // `module` stays the name of the loader.
    let lib = "module.exports = () => 1\n";
    let now = Fixture::new(&[("lib.js", lib)]).now();
    assert_eq!(ask(&now, "lib.js", lib, "|module"), ["External", "lib.js:1:1 exports"]);
}

/// A type means the module itself, and a value a promise of it.
#[test]
fn a_module_can_stand_in_a_type() {
    let kit = "export class Box { open() {} }\nexport namespace Sub { export type Part = { id: 1 } }\nexport function open() {}\n";
    let lib = "export let box: import('./kit').Box | undefined\nexport declare function all(): Promise<import('./kit').Box>\nexport const lazy = import('./kit')\n";
    let user = "import { all, box, lazy } from './lib'
box.open()
let part: import('./kit').Sub.Part
part.id
let whole: typeof import('./kit')
whole.open()
type Open = typeof import('./kit').open
async function go() {
  (await all()).open();
  (await lazy).open()
  import('./kit').then(it => it)
}
let cast = part as import('./kit').Box
";
    let now = Fixture::new(&[("kit.ts", kit), ("lib.ts", lib), ("user.ts", user)]).now();
    let at = |quote: &str| ask(&now, "user.ts", user, quote).join(", ");
    assert_eq!(at("box.|open"), "kit.ts:1:20 open");
    assert_eq!((at(".|Sub"), at("Sub.|Part")), ("kit.ts:2:18 Sub".into(), "kit.ts:2:36 Part".into()));
    assert_eq!(at("part.|id"), "kit.ts:2:45 id");
    assert_eq!(at("whole.|open"), "kit.ts:3:17 open");
    assert_eq!(at("').|open"), "kit.ts:3:17 open");
    assert_eq!(at("all()).|open"), "kit.ts:1:20 open");
    assert_eq!(at("lazy).|open"), "kit.ts:3:17 open");
    assert_eq!(at(".|then"), "External");
    assert_eq!(at("as import('./kit').|Box"), "kit.ts:1:14 Box");
    assert_eq!(ask(&now, "lib.ts", lib, "import('./kit').|Box"), ["kit.ts:1:14 Box"]);
}

/// `declare module "./other"` adds to what the other module exports, and the parts have their uses in common.
#[test]
fn parts_of_a_type_in_several_modules_are_one() {
    let page = "export interface Page { id: 1 }\nexport interface Other { id: 1 }\nlet page: Page\n";
    let add = "import { Page } from './index'\ndeclare module './index' { interface Page { extra: 1 } interface Fresh { id: 1 } }\ndeclare module 'outside' { interface Page { far: 1 } }\nlet own: Page\n";
    let files = [("add.ts", add), ("index.ts", "export * from './page'\n"), ("page.ts", page)];
    let now = Fixture::new(&files).now();
    let uses = |path: &str, quote: &str| {
        let source = files.iter().find(|(name, _)| *name == path).unwrap().1;
        uses_of(&now, path, source, quote, Purpose::Read)
    };
    let all = ["add.ts:1:10 Page", "add.ts:4:10 Page", "page.ts:3:11 Page"];
    assert_eq!(uses("page.ts", "interface |Page"), all);
    assert_eq!(uses("add.ts", "interface |Page"), all);
    assert_eq!(uses("page.ts", "interface |Other"), [""; 0]);
    // Nobody imports the outside module, so nobody gets the name from there.
    assert_eq!(uses("add.ts", "'outside' { interface |Page"), [""; 0]);
    let taker = [&files[..], &[("taker.ts", "import * as it from 'outside'\nit.show()\n")]].concat();
    let found = uses_of(&Fixture::new(&taker).now(), "add.ts", add, "'outside' { interface |Page", Purpose::Read);
    assert_eq!(found, ["Linked add.ts:3:38 Page"]);
    // A module that is not there can be any.
    let lost = add.replace("'./index' {", "'./lost' {");
    let now = Fixture::new(&[("add.ts", &lost), files[1], files[2]]).now();
    let found = uses_of(&now, "page.ts", page, "interface |Page", Purpose::Read);
    assert_eq!(
        found,
        ["add.ts:1:10 Page", "Linked add.ts:2:37 Page", "add.ts:4:10 Page", "page.ts:3:11 Page"]
            .iter()
            .filter(|line| !line.starts_with("Linked"))
            .copied()
            .chain(["Linked add.ts:2:37 Page"])
            .collect::<Vec<_>>()
    );
}

/// A name that a module does not hand out cannot be what an import of it asks for, and the name that an import gives a
/// declaration is known in one file only.
#[test]
fn only_a_public_name_can_be_meant_from_elsewhere() {
    let lib = "export function show() {}\nfunction hidden() {}\n";
    let user = "import { hidden, show as path } from './lib'\nhidden()\npath()\nunknown().path\nunknown().show\nfunction unknown(it) { return it }\n";
    let now = Fixture::new(&[("lib.ts", lib), ("user.ts", user)]).now();
    assert_eq!(uses_of(&now, "lib.ts", lib, "|hidden", Purpose::Read), [""; 0]);
    let open = "OpenUse(UnknownReceiver) user.ts:5:11 show";
    let uses = uses_of(&now, "lib.ts", lib, "|show", Purpose::Read);
    assert_eq!(uses, ["user.ts:1:18 show", "user.ts:1:26 path", "user.ts:3:1 path", open]);
}

/// Every manifest and every file that a lookup missed reaches exactly the files that asked for it.
#[test]
fn an_edited_manifest_redoes_the_files_that_it_places() {
    let config = |to: &str| format!("{{ \"compilerOptions\": {{ \"paths\": {{ \"@/*\": [\"./{to}/*\"] }} }} }}");
    let (mapped, plain) = ("import { run } from '@/run'\nrun()\n", "import { run } from './b/run'\nrun()\n");
    let kit = r#"{ "name": "kit", "exports": "./run.ts" }"#;
    let user = "import { run } from 'kit'\nrun()\n";
    let mut project = Fixture::new(&[
        ("a/run.ts", RUN),
        ("b/run.ts", RUN),
        ("b/package.json", kit),
        ("node_modules", "/p/b"),
        ("tsconfig.json", &config("a")),
        ("mapped.ts", mapped),
        ("plain.ts", plain),
        ("user.ts", user),
    ]);
    let show = |project: &Fixture| {
        let now = project.now();
        assert_eq!(everything(&now), everything(&project.fresh()));
        [("mapped.ts", mapped), ("user.ts", user)].map(|(path, text)| ask(&now, path, text, "|run()").join(", "))
    };
    let (a, b, missing) = ("a/run.ts:1:17 run", "b/run.ts:1:17 run", "Unresolved(MissingModule)");
    assert_eq!(show(&project), [a, b]);
    project.edit("tsconfig.json", Some(&config("b")));
    assert_eq!(project.last.dropped_results, 2, "a relative import asks for no config");
    assert_eq!(show(&project), [b, b]);
    project.edit("tsconfig.json", Some(&config("c")));
    assert_eq!(show(&project), [missing, b]);
    // The mapping reaches a file that is new, and leaves one that is gone.
    project.edit("c/run.tsx", Some(RUN));
    assert_eq!(project.last.dropped_results, 1);
    assert_eq!(show(&project), ["c/run.tsx:1:17 run", b]);
    project.edit("c/run.tsx", None);
    assert_eq!(show(&project), [missing, b]);
    project.edit("b/package.json", Some(&kit.replace("./run.ts", "./other.ts")));
    assert_eq!(show(&project), [missing, missing]);
    project.edit("b/package.json", Some(&kit.replace("\"kit\"", "\"tool\"")));
    assert_eq!(show(&project), [missing, "External"]);
    project.edit("node_modules", Some(""));
    project.edit("b/package.json", Some(kit));
    assert_eq!(show(&project), [missing, missing]);
    // A version or a script places nothing.
    project.edit("b/package.json", Some(&kit.replace("{ ", "{ \"version\": \"2.0.0\", ")));
    assert_eq!(project.last.changed_keys, 0);
}

#[test]
fn an_import_can_lead_to_a_file_that_nobody_lists() {
    let user = "import data from './data.json'\nimport { run } from '../ignored/made'\nimport gone from './gone'\nuse(data, data.run, run, gone)\n";
    let files = [("app/data.json", "{ \"run\": 1 }"), ("ignored/made.ts", RUN), ("app/user.ts", user)];
    let now = Fixture::new(&files).now();
    let loads = everything(&now).into_iter().find(|line| line.contains("user.ts loads"));
    assert_eq!(loads.unwrap(), r#"/p/app/user.ts loads ["/p/app/data.json", "/p/ignored/made.ts", "Some(Missing)"]"#);
    let at = |quote: &str| ask(&now, "app/user.ts", user, quote).join(", ");
    assert_eq!([at("use(|data"), at("data.|run")], ["External"; 2]);
    // Code can pass on what the project declares, also code that nobody lists.
    assert_eq!(at("run, |run"), "Unresolved(Unsupported)");
    assert_eq!(at("run, |gone"), "Unresolved(MissingModule)");
}

/// Something that nobody can or may read takes its place all the same, so no later file stands for the path.
#[test]
fn an_import_does_not_pass_by_what_nobody_can_read() {
    let user = "import { run } from './ignored/kit'\nrun()\n";
    let index = ("ignored/kit/index.ts", RUN);
    let leads = |files: &[(&str, &str)]| {
        let now = Fixture::new(&[files, &[("user.ts", user)]].concat()).now();
        ask(&now, "user.ts", user, "|run()").join(", ")
    };
    assert_eq!(leads(&[index]), "Unresolved(Unsupported)");
    assert_eq!(leads(&[index, ("ignored/kit.ts", UNREAD)]), "Unresolved(MissingModule)");
    let listed = "import { run } from './kit'\nrun()\n";
    let mut project = Fixture::new(&[("user.ts", listed), ("kit/index.ts", RUN), ("kit.json", UNREAD)]);
    let meant = |of: &Fixture| ask(&of.now(), "user.ts", listed, "|run()").join(", ");
    assert_eq!(meant(&project), "Unresolved(MissingModule)");
    project.edit("kit.json", None);
    assert_eq!(meant(&project), "kit/index.ts:1:17 run");
}

/// Which files count that nobody lists depends on what is there now, and not on the way to it.
#[test]
fn unlisted_files_come_and_go_like_in_a_new_engine() {
    let user = "import data from './ignored/kit'\nimport other from './ignored/other.json'\ndata; other\n";
    let mut project = Fixture::new(&[("user.ts", user), ("ignored/kit.json", "{}"), ("lone.ts", "export {}\n")]);
    let steps: [&[(&str, Option<&str>)]; 9] = [
        // The next place that the import looks at only counts now.
        &[("ignored/kit.json", None), ("ignored/kit.vue", Some(""))],
        &[("ignored/kit.tsx", Some(""))],
        // Two places at once, of which the later one means nothing.
        &[("ignored/kit.tsx", None), ("ignored/kit.json", Some("{}")), ("ignored/other.json", Some("{}"))],
        &[("lone.ts", Some("export const one = 1\n"))],
        &[("ignored/kit.vue", None)],
        &[("ignored/kit.json", None), ("ignored/other.json", None)],
        &[("kit.ts", Some("import all from './ignored/kit.vue'\nall\n")), ("ignored/kit.vue", Some(""))],
        // Something that nobody can read is no missing file, and can be read later.
        &[("ignored/kit.ts", Some(UNREAD)), ("ignored/kit.vue", Some(UNREAD))],
        &[("ignored/kit.ts", None), ("ignored/kit.vue", Some(""))],
    ];
    for step in steps {
        step.iter().for_each(|(path, text)| project.write(path, *text));
        let now = project.build();
        let fresh = project.fresh();
        assert_eq!(everything(&now), everything(&fresh), "{step:?}");
        let beside =
            |of: &Generation| of.unlisted().iter().map(|file| of.file(*file).path.to_string()).collect::<BTreeSet<_>>();
        let sought = |of: &Generation| of.sought().into_iter().collect::<BTreeSet<_>>();
        assert_eq!((beside(&now), sought(&now)), (beside(&fresh), sought(&fresh)), "{step:?}");
    }
}

#[test]
fn a_module_that_is_not_there_leaves_a_doubt_for_the_names_it_is_asked_for() {
    let lib = "export default function run() {}\n";
    let uses = |user: &str| {
        let kit = ("kit/package.json", r#"{ "name": "kit", "exports": "./dist/index.js" }"#);
        let files = [("lib.ts", lib), kit, ("node_modules", "/p/kit"), ("user.ts", user)];
        uses_of(&Fixture::new(&files).now(), "lib.ts", lib, "|run", Purpose::Read)
    };
    assert_eq!(uses("import other from './gone'\nother()\n"), [""; 0]);
    let named = ["UnresolvedImport user.ts:1:10 run", "UnresolvedImport user.ts:2:1 run"];
    assert_eq!(uses("import { run } from './gone'\nrun()\n"), named);
    // The package is there, and nobody knows which of its files this is.
    let default = ["UnresolvedImport user.ts:1:8 other", "UnresolvedImport user.ts:2:1 other"];
    assert_eq!(uses("import other from 'kit'\nother()\n"), default);
    // What a module exports can also be the member of an object.
    let lib = "module.exports = { run() {}, walk() {} }\n";
    let now = Fixture::new(&[("lib.js", lib), ("user.js", "const { run } = require('./gone')\nrun()\n")]).now();
    let of = |quote: &str| uses_of(&now, "lib.js", lib, quote, Purpose::Read);
    assert_eq!(of("|run"), ["UnresolvedImport user.js:1:9 run", "UnresolvedImport user.js:2:1 run"]);
    assert_eq!(of("|walk"), [""; 0]);
}

/// The property written by a CommonJS assignment keeps its spelling, also in `{ run }`, and so do all that load it.
#[test]
fn a_commonjs_property_keeps_its_spelling() {
    let user = "const lib = require('./lib')\nlib.run()\n";
    let sites = |lib: &str| {
        let now = Fixture::new(&[("lib.js", lib), ("user.js", user)]).now();
        uses_of(&now, "lib.js", lib, "function |run", Purpose::Rename)
    };
    assert_eq!(sites("function run() {}\nmodule.exports = { run }\n"), ["lib.js:2:20 run"]);
    assert_eq!(sites("function run() {}\nexports.run = run\nexports.run()\n"), ["lib.js:2:15 run"]);
    // In a module of clauses the compiler reads no other exports.
    let both = "export function run() {}\nmodule.exports = { run }\n";
    assert_eq!(sites(both), ["lib.js:2:20 run", "user.js:2:5 run"]);
}

/// A function can load another module under a name that the file has already, or that nothing outside of it has.
#[test]
fn a_value_keeps_the_import_that_its_name_meant_where_it_was_written() {
    let repo = "class Repo { save() {} }\nexports.Repo = Repo\n";
    let inner = "let box\nfunction set() {\n  const { Repo } = require('./a')\n  box = new Repo()\n}\nset()\n";
    let user = "const { box } = require('./kit')\nbox.save()\n";
    for outer in ["", "const { Repo } = require('./b')\n"] {
        let kit = format!("{outer}{inner}module.exports = {{ box }}\n");
        let files = [("a.js", repo), ("b.js", repo), ("c.js", repo), ("kit.js", &kit), ("user.js", user)];
        let mut project = Fixture::new(&files);
        for module in ["a", "c", "a"] {
            let now = project.edit("kit.js", Some(&kit.replace("./a", &format!("./{module}"))));
            assert_eq!(ask(&now, "user.js", user, "box.|save"), [format!("{module}.js:1:14 save")]);
            for other in ["a", "b", "c"] {
                let uses = uses_of(&now, &format!("{other}.js"), repo, "{ |save", Purpose::Read);
                assert_eq!(uses, if other == module { vec!["user.js:2:5 save"] } else { Vec::new() });
            }
            assert_eq!(everything(&now), everything(&project.fresh()));
        }
    }
}

/// `/// <reference path="./globals.d.ts" />` above the first statement makes the other file a part of the program. It
/// binds nothing, so nothing else changes.
#[test]
fn a_comment_can_refer_to_a_file() {
    let globals = ("globals.d.ts", "declare const version: string\n");
    let led = |path: &str, text: &str| {
        let now = Fixture::new(&[(path, text), ("sub/deep.ts", "export {}\n"), globals]).now();
        let line = everything(&now).into_iter().find(|line| line.starts_with(&format!("/p/{path} loads"))).unwrap();
        line.split_once(" loads ").unwrap().1.replace("/p/", "")
    };
    let found = r#"["globals.d.ts"]"#;
    for text in [
        "/// <reference path=\"./globals.d.ts\" />\nversion\n",
        "///<reference path='globals.d.ts'/>\n",
        "/// <reference no-default-lib=\"true\" path = \"./globals.d.ts\" />",
        "// about\n/* this */\n/// <reference path=\"./globals\" />\nexport {}\n",
        "#!/usr/bin/env node\n/// <reference path=\"./globals.d.ts\" />\nversion\n",
    ] {
        for path in ["a.ts", "a.tsx", "a.js", "a.d.ts"] {
            assert_eq!(led(path, text), found, "{path} {text}");
        }
    }
    assert_eq!(led("sub/a.ts", "/// <reference path=\"../globals.d.ts\" />\n"), found);
    assert_eq!(led("a.ts", "/// <reference path=\"./lost.d.ts\" />\n"), r#"["Some(Missing)"]"#);
    for text in [
        "version\n/// <reference path=\"./globals.d.ts\" />\n",
        "// <reference path=\"./globals.d.ts\" />\n",
        "/* /// <reference path=\"./globals.d.ts\" /> */\n",
        "/// <reference path=\"./globals.d.ts\">\n",
        "/// <reference types=\"node\" />\n/// <reference lib=\"dom\" />\n",
    ] {
        assert_eq!(led("a.ts", text), "[]", "{text}");
    }
    let user = "/// <reference path=\"./globals.d.ts\" />\nconst shown = version\n";
    let mut project = Fixture::new(&[("a.ts", user), globals]);
    let read = |now: &_| uses_of(now, "globals.d.ts", globals.1, "|version", Purpose::Rename);
    assert_eq!(read(&project.now()), read(&Fixture::new(&[("a.ts", &user.replace("///", "//")), globals]).now()));
    for (path, text) in
        [("globals.d.ts", None), ("a.ts", Some("version\n")), ("a.ts", Some(user)), ("globals.d.ts", Some(globals.1))]
    {
        project.edit(path, text);
        assert_eq!(everything(&project.now()), everything(&project.fresh()), "{path} {text:?}");
    }
}

/// Node gives the object of all exports to whoever imports a CommonJS file by its default.
#[test]
fn the_default_of_a_commonjs_module_is_all_that_it_exports() {
    let user = "import lib from './lib'\nlib.run()\nuse(lib)\n";
    let at = |lib: &str, quote: &str| meant(&[("app/lib.js", lib)], user, quote);
    for (lib, run) in [
        ("exports.run = () => 1\n", "app/lib.js:1:9 run"),
        ("module.exports.run = () => 1\n", "app/lib.js:1:16 run"),
        ("module.exports = { size: 1, run() {} }\n", "app/lib.js:1:29 run"),
        ("function run() {}\nmodule.exports = { run }\n", "app/lib.js:1:10 run"),
    ] {
        assert_eq!([at(lib, "(|lib"), at(lib, "lib.|run")], ["module app/lib.js", run], "{lib}");
    }
    // A module of clauses has a default or none, and a CommonJS file can say itself what it is.
    for (lib, expected) in [
        ("export const run = 1\n", "Unresolved(UnknownName)"),
        ("export const run = 1\nexports.size = 2\n", "Unresolved(UnknownName)"),
        ("export default 1\n", "app/lib.js:1:1 default"),
        ("module.exports = class Kit { run() {} }\n", "app/lib.js:1:24 Kit"),
        ("exports.run = 1\nexports.default = 2\n", "app/lib.js:2:9 default"),
    ] {
        assert_eq!(at(lib, "(|lib"), expected, "{lib}");
    }
}
