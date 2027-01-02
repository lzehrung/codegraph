//! SCSS names have different owners even when all their letters are the same.

use super::support::{ask, Fixture};

#[test]
fn module_consumers_see_only_local_classes_after_edits_and_reopen() {
    use super::stored::{kept, reopen};
    use super::support::everything;
    let sheet = ".card {} .card {} #id {} :global(.foreign) {} .card-title {}";
    let app = r#"import styles, { card as named } from './a.module.scss';
import * as all from './a.module.scss';
const req = require('./a.module.scss');
const out = [styles.card, styles['card'], named, all.card, req.card, styles.foreign, styles.id];
function test(styles: any) { return styles.card; }
"#;
    let base = r#".row {} .local { composes: row; } .entry { composes: card from "./a.module.scss"; }"#;
    let mut project = Fixture::new(&[("use.ts", app), ("b.module.css", base), ("a.module.scss", sheet), ("plain.scss", sheet)]);
    for (text, visible) in [(Some(sheet), true), (Some(".changed {}"), false), (None, false), (Some(sheet), true)] {
        let now = project.edit("a.module.scss", text);
        let at = |q| ask(&now, "use.ts", app, q).join(",");
        for pos in ["styles.|card", "styles['|card", "'], |named", "all.|card", "req.|card"] {
            assert_eq!(at(pos) == "a.module.scss:1:2 card", visible, "{pos}: {}", at(pos));
        }
        for pos in ["return styles.|card", "styles.|foreign", "styles.|id"] {
            assert!(!at(pos).contains(".scss:"), "{pos}");
        }
        let local = |q| ask(&now, "b.module.css", base, q).join(",");
        if visible {
            use super::support::{declared_in, file_id, offset_of};
            use crate::engine::answers::{references, Purpose};
            let target = declared_in(&now, "a.module.scss", sheet, ".|card {}");
            let found = references(&now, target, Purpose::Read, 1);
            assert!(!found.is_complete());
            let has = |file, source, quote| {
                let at = offset_of(file, source, quote);
                let index = file_id(&now, file);
                let facts = now.facts(index).unwrap();
                found.sites.iter().any(|site| site.file == index && facts.uses[site.at].span.start == at)
            };
            assert!(has("a.module.scss", sheet, "{} .|card"));
            assert!(has("b.module.css", base, "composes: |card"));
            for pos in ["styles.|card", "styles['|card", "'], |named", "all.|card", "req.|card"] {
                assert!(has("use.ts", app, pos), "{pos}: {:?}", found.sites);
            }
            assert!(!has("use.ts", app, "return styles.|card"));
        }
        assert_eq!(local("composes: |row"), "b.module.css:1:2 row");
        assert_eq!(local("composes: |card") == "a.module.scss:1:2 card", visible);
        let want = everything(&project.fresh());
        assert_eq!(everything(&now), want);
        assert_eq!(everything(&reopen(&project, &kept(&now)).0), want);
    }
}

#[test]
fn ordered_names_parameters_and_flow_writes() {
    let text = r#"$ink_color: 1;
@function paint($shade: $ink-color) { @return $shade; }
@mixin paint($shade) { color: $shade; }
.box {
  left: $ink-color;
  $ink-color: $ink_color + 1;
  @if true { $ink_color: 4; }
  @include paint($shade: paint($shade: $ink_color));
  @each $ink_color in $ink_color { right: $ink-color; }
  bottom: $ink_color;
}
.other { top: $ink-color; }
"#;
    let now = Fixture::new(&[("main.scss", text)]).now();
    let at = |q| ask(&now, "main.scss", text, q).join(",");
    for (use_at, declared) in [
        ("$shade: |$ink-color", "|$ink_color: 1"),
        ("left: |$ink-color", "|$ink_color: 1"),
        ("$ink-color: |$ink_color", "|$ink_color: 1"),
        ("true { |$ink_color", "|$ink-color: $ink_color"),
        ("@include |paint", "@mixin |paint"),
        ("@include paint(|$shade", "@mixin paint(|$shade"),
        ("$shade: |paint", "@function |paint"),
        ("$shade: paint(|$shade", "@function paint(|$shade"),
        ("@return |$shade", "@function paint(|$shade"),
        ("color: |$shade", "@mixin paint(|$shade"),
        ("in |$ink_color", "|$ink-color: $ink_color"),
        ("right: |$ink-color", "@each |$ink_color"),
        ("bottom: |$ink_color", "|$ink-color: $ink_color"),
        ("top: |$ink-color", "|$ink_color: 1"),
    ] {
        let target = at(declared);
        assert!(target.starts_with("main.scss:"), "{declared}: {target}");
        assert_eq!(at(use_at), target, "{use_at}");
    }
}

#[test]
fn global_assignments_and_exact_selectors() {
    let text = "$ink: 1; .ink_color { $ink: 2; $ink: 3 !global; color: $ink; }\n\
        %ink_color { left: $ink; } .b { @extend %ink_color; @extend .ink_color; }";
    let now = Fixture::new(&[("main.scss", text)]).now();
    let at = |q| ask(&now, "main.scss", text, q);
    assert_eq!(at("|$ink: 3"), ["main.scss:1:1 $ink"]);
    assert_eq!(at("color: |$ink"), at("|$ink: 2"));
    assert_eq!(at("@extend %|ink_color"), ["main.scss:2:2 ink_color"]);
    assert_eq!(at("@extend .|ink_color"), ["main.scss:1:11 ink_color"]);
}

#[test]
fn a_namespace_is_local_and_exact_but_its_members_are_not() {
    let lib = "$ink_color: 1 !default; $_hidden: 1; %base {} @mixin paint($shade) { color: $shade; }";
    let text = r#"@use "theme" as my_theme with ($ink-color: 2);
@use "sass:color" as c;
.item { color: my_theme.$ink-color; @include my_theme.paint($shade: 1); @extend %base;
  left: my-theme.$ink-color; right: my_theme.$-hidden; top: c.$ink-color; }"#;
    let now = Fixture::new(&[("app/main.scss", text), ("app/theme/_index.scss", lib), ("_theme.scss", lib)]).now();
    let at = |q| ask(&now, "app/main.scss", text, q);
    let there = |q| ask(&now, "app/theme/_index.scss", lib, q);
    assert_eq!(at("color: |my_theme"), ["app/main.scss:1:17 my_theme"]);
    assert_eq!(at("my_theme.|$ink-color"), there("|$ink_color"));
    assert_eq!(at("with (|$ink-color"), there("|$ink_color"));
    assert_eq!(at("my_theme.|paint"), there("|paint"));
    assert_eq!(at("paint(|$shade"), there("|$shade"));
    assert_eq!(at("@extend %|base"), there("%|base"));
    for q in ["my-theme.|$ink-color", "my_theme.|$-hidden", "c.|$ink-color"] {
        assert!(!at(q).join(",").contains(".scss:"), "{q}");
    }
}

#[test]
fn prefix_filters_and_keyword_targets_survive_edits_and_reopen() {
    use super::stored::{kept, reopen};
    use super::support::everything;
    let lib = "$width: 1; $height: 2; @mixin paint($x_y) { width: $x-y; }";
    let api = r#"@forward "lib" as ui-* hide $ui-height;"#;
    let text = r#"@use "api" as *;
.x { @include ui-paint($x-y: 3); width: $ui-width; height: $ui-height; }"#;
    let mut p = Fixture::new(&[("main.scss", text), ("_lib.scss", lib), ("api.scss", api)]);
    for (path, change, visible) in [
        ("api.scss", Some(api), true),
        ("api.scss", Some(r#"@forward "lib" as ui-* show $ui-height;"#), false),
        ("api.scss", None, false),
        ("api.scss", Some(api), true),
        ("lib.scss", Some(lib), false),
        ("lib.scss", None, true),
    ] {
        let now = p.edit(path, change);
        let at = |q| ask(&now, "main.scss", text, q);
        for (q, target) in [("|ui-paint", "|paint"), ("|$x-y", "|$x_y"), ("|$ui-width", "|$width")] {
            let expected = ask(&now, "_lib.scss", lib, target);
            assert!(expected.join(",").contains("_lib.scss:"));
            assert_eq!(at(q) == expected, visible, "{q}: {:?}", at(q));
        }
        assert_eq!(at("|$ui-height") == ask(&now, "_lib.scss", lib, "|$height"), change.is_some_and(|s| s.contains(" show ")));
        let want = everything(&p.fresh());
        assert_eq!(everything(&now), want);
        assert_eq!(everything(&reopen(&p, &kept(&now)).0), want);
    }
}

#[test]
fn an_import_can_change_an_earlier_global_even_after_a_use() {
    use super::support::declared_in;
    use crate::engine::answers::rename_references;
    let tokens = "$size: 17;";
    let main = r#"@use "tokens"; $size: 3; @import "part";
.probe { --truth:#{$size + tokens.$size - 17}; }"#;
    for (via, blocked) in [("@import 'tokens';", true), ("@use 'tokens';", false)] {
        let now = Fixture::new(&[("_tokens.scss", tokens), ("_part.scss", via), ("main.scss", main)]).now();
        let target = declared_in(&now, "_tokens.scss", tokens, "|$size");
        let rename = rename_references(&now, target, "$width", 1);
        assert_eq!(!rename.is_complete() || !rename.obstacles.is_empty(), blocked, "{via}");
    }
}

#[test]
fn an_interpolated_extend_can_name_a_placeholder_but_not_a_function() {
    use super::support::declared_in;
    use crate::engine::answers::{references, Purpose};
    let base = "%card { color: red; } @function card() { @return red; }";
    let page = r#"@use "base"; $kind: card; .probe { @extend %#{$kind}; }"#;
    let now = Fixture::new(&[("_base.scss", base), ("main.scss", page)]).now();
    let listed = |q| references(&now, declared_in(&now, "_base.scss", base, q), Purpose::Read, 1);
    assert!(!listed("%|card").is_complete());
    assert!(listed("function |card").is_complete());
}

#[test]
fn a_search_root_is_evidence_for_a_reader_only() {
    use super::support::file_id;
    use crate::engine::answers::{definition, Answer};
    let now = Fixture::new(&[("page.scss", "@use 'colors';"), ("lib/colors/_index.scss", "$ink: red;")]).now();
    let page = file_id(&now, "page.scss");
    let index = file_id(&now, "lib/colors/_index.scss");
    assert_eq!(definition(&now, page, 1, 7), Answer::LikelyModule(index));
}

#[test]
fn a_guarded_declaration_is_a_possible_write_to_the_callers_variable() {
    use super::support::declared_in;
    use crate::engine::answers::{references, Purpose};
    let page = "$value: 17; @import 'legacy';";
    let part = "$value: 99 !default;";
    let now = Fixture::new(&[("main.scss", page), ("_legacy.scss", part)]).now();
    let found = references(&now, declared_in(&now, "main.scss", page, "|$value"), Purpose::Read, 1);
    assert!(!found.is_complete());
    assert!(!ask(&now, "_legacy.scss", part, "|$value").join(",").starts_with("_legacy.scss:"));
}

#[test]
fn repeated_forwards_use_their_own_prefix() {
    let text = r#"@forward "leaf" as thin-* show $thin-size; @forward "leaf" as wide-* show $wide-size;"#;
    let now = Fixture::new(&[("api.scss", text), ("_leaf.scss", "$size: 17;")]).now();
    for at in ["|$thin-size", "|$wide-size"] {
        assert_eq!(ask(&now, "api.scss", text, at), ["_leaf.scss:1:1 $size"]);
    }
}

#[test]
fn a_partial_reads_the_callers_variable_but_not_an_unrelated_one() {
    use super::support::{declared_in, file_id};
    use crate::engine::answers::{references, Purpose};
    let page = "$value: 17; @import 'legacy';";
    let part = "@function read() { @return $value; }";
    let now = Fixture::new(&[("main.scss", page), ("_legacy.scss", part), ("_decoy.scss", "$value: 99;")]).now();
    let found = references(&now, declared_in(&now, "main.scss", page, "|$value"), Purpose::Read, 1);
    assert_eq!(found.sites.len(), 1);
    assert_eq!(found.sites[0].file, file_id(&now, "_legacy.scss"));
}

#[test]
fn escaped_spellings_are_not_proof_of_a_complete_list() {
    use super::support::declared_in;
    use crate::engine::answers::{references, Purpose};
    let text = r#"$a\6d ount: 17; .box { width: $amount; }"#;
    let now = Fixture::new(&[("main.scss", text)]).now();
    let target = declared_in(&now, "main.scss", text, "|$a");
    assert!(!references(&now, target, Purpose::Read, 1).is_complete());
}

#[test]
fn import_only_partials_and_preceding_loads() {
    let text = r#"@use "kit";
.a { x: $ink; y: kit.$ink; }
@import "kit";
.b { z: $ink; }"#;
    let now = Fixture::new(&[("main.scss", text), ("_kit.scss", "$ink: 1;"), ("_kit.import.scss", "$ink: 2;")]).now();
    let at = |q| ask(&now, "main.scss", text, q);
    assert!(!at("x: |$ink").join(",").contains(".scss:"));
    assert_eq!(at("kit.|$ink"), ["_kit.scss:1:1 $ink"]);
    assert_eq!(at("z: |$ink"), ["_kit.import.scss:1:1 $ink"]);
}

#[test]
fn a_guarded_write_can_have_different_owners_in_two_entries() {
    let body = "$mode: 0 !default; .light-blue { width: $mode; }";
    let mut project = Fixture::new(&[("_body.scss", body), ("a.scss", "$mode: 1; @import 'body';"),
        ("b.scss", "$mode: 2; @import 'body';")]);
    let got = |now: &crate::engine::generation::Generation| ask(now, "_body.scss", body, "width: |$mode");
    let read = got(&project.now()).join(",");
    assert!(!read.starts_with("_body.scss:") && !read.starts_with("a.scss:") && !read.starts_with("b.scss:"), "{read}");
    project.edit("a.scss", None);
    let alone = project.edit("b.scss", None);
    assert_eq!(got(&alone), ["_body.scss:1:1 $mode"]);
    assert_eq!(ask(&alone, "_body.scss", body, ".|light-blue"), ["_body.scss:1:21 light-blue"]);
}

#[test]
fn an_import_on_a_possible_load_path_can_supply_a_guarded_setting() {
    use super::stored::{kept, reopen};
    use super::support::{declared_in, everything};
    use crate::engine::answers::rename_references;
    let file = "src/themes/_panel.scss";
    let text = "$width: 1 !default; .box { width: $width; }";
    let owner = "src/themes/dark.scss";
    let entry = "$width: 2; @import 'themes/panel';";
    let mut project = Fixture::new(&[(file, text), (owner, entry)]);
    for (input, open) in [(Some(entry), true), (Some("$width: 2; @import 'other/panel';"), false),
        (Some(entry), true), (None, false)] {
        let now = project.edit(owner, input);
        let got = ask(&now, file, text, "width: |$width").join(",");
        assert_eq!(got.starts_with("src/themes/_panel.scss:"), !open, "{got}");
        if open {
            let decl = declared_in(&now, owner, entry, "|$width");
            let result = rename_references(&now, decl, "$size", 1);
            assert!(!result.is_complete());
            let own = declared_in(&now, file, text, "|$width");
            assert!(!rename_references(&now, own, "$size", 1).is_complete());
        }
        let want = everything(&project.fresh());
        assert_eq!(everything(&now), want);
        assert_eq!(everything(&reopen(&project, &kept(&now)).0), want);
    }
}

#[test]
fn an_imported_variable_and_a_repeated_css_export_have_one_slot() {
    let text = "@import 'lib'; $ink: 2; .x { color: $ink; }";
    let css = ".hero-banner {} @media screen { .hero-banner { color: red; } }";
    let p = Fixture::new(&[("_lib.scss", "$ink: 1;"), ("main.scss", text), ("app.module.css", css)]).now();
    assert_eq!(ask(&p, "main.scss", text, "|$ink: 2"), ["_lib.scss:1:1 $ink"]);
    assert_eq!(ask(&p, "main.scss", text, "color: |$ink"), ["_lib.scss:1:1 $ink"]);
    assert_eq!(ask(&p, "app.module.css", css, "screen { .|hero-banner"), ["app.module.css:1:2 hero-banner"]);
}

#[test]
fn names_of_imported_partials_follow_the_order_of_the_calling_file() {
    let src = ".x { @include paint; @include later; }";
    let mut project = Fixture::new(&[("_visual.scss", src), ("_paint.scss", "@mixin paint {}"),
        ("_later.scss", "@mixin later {}"), ("_kit.scss", "@import 'paint';"),
        ("main.scss", "@import 'kit', 'visual', 'later';")]);
    let go = |now: &crate::engine::generation::Generation, q| ask(now, "_visual.scss", src, q);
    let now = project.now();
    assert_eq!(go(&now, "|paint"), ["_paint.scss:1:8 paint"]);
    assert!(!go(&now, "|later").join(",").contains("_later.scss:"));
    let moved = project.edit("main.scss", Some("@import 'visual', 'kit';"));
    assert!(!go(&moved, "|paint").join(",").contains("_paint.scss:"));
}

#[test]
fn renaming_a_write_by_its_outline_handle_also_edits_the_imported_declaration() {
    use super::support::{declared_in, file_id, listed_as};
    use crate::engine::answers::rename_references;
    let lib = "$x: 1; .lib { w: $x; }";
    let main = "@use 'lib' as *;\n$x: 2;\n.a { w: $x; }";
    let now = Fixture::new(&[("_lib.scss", lib), ("main.scss", main)]).now();
    let file = file_id(&now, "main.scss");
    let facts = now.facts(file).unwrap();
    let (decl, _) = facts.decls.iter().find(|(_, item)| facts.text(item.name) == "$x").unwrap();
    let write = crate::engine::answers::Declared { file, decl };
    let target = declared_in(&now, "_lib.scss", lib, "|$x");
    let edits = rename_references(&now, write, "$y", 1);
    assert_eq!(edits.twins, [target]);
    assert_eq!(listed_as(&now, &edits), ["_lib.scss:1:18 $x", "main.scss:2:1 $x", "main.scss:3:9 $x"]);
    assert!(edits.is_complete() && edits.obstacles.is_empty());
}

#[test]
fn a_name_in_a_separate_module_does_not_prevent_renaming_a_placeholder() {
    use super::support::{declared_in, listed_as};
    use crate::engine::answers::rename_references;
    let base = "%a { color: red; }";
    let now = Fixture::new(&[("_base.scss", base), ("_other.scss", "%b { color: blue; }"),
        ("main.scss", "@use 'base'; .x { @extend %a; }"), ("other-main.scss", "@use 'other'; .y { @extend %b; }")]).now();
    let target = declared_in(&now, "_base.scss", base, "%|a");
    let edits = rename_references(&now, target, "b", 1);
    assert!(edits.is_complete() && edits.obstacles.is_empty(), "{:?}", listed_as(&now, &edits));
    assert_eq!(listed_as(&now, &edits), ["main.scss:1:28 a"]);
}

#[test]
fn a_loaded_namespace_cannot_get_a_member_from_a_parallel_import_only_file() {
    use super::support::{declared_in, listed_as};
    use crate::engine::answers::{references, Purpose};
    let lib = "$tone: red;";
    let mut project = Fixture::new(&[("_lib.import.scss", lib), ("_lib.scss", "$other: blue;"),
        ("main.scss", "@use 'lib'; .a { color: lib.$tone; }"), ("legacy.scss", "@import 'lib'; .b { color: $tone; }")]);
    for (source, complete) in [(Some("$other: blue;"), true), (Some("@forward 'missing';"), false)] {
        let g = project.edit("_lib.scss", source);
        let own = declared_in(&g, "_lib.import.scss", lib, "|$tone");
        let list = references(&g, own, Purpose::Read, 1);
        assert_eq!(list.is_complete(), complete, "{:?}", listed_as(&g, &list));
        assert_eq!(list.sites.len(), 1);
    }
}

#[test]
fn writes_to_imported_variables_are_in_the_rename() {
    use super::support::{declared_in, listed_as};
    use crate::engine::answers::rename_references;
    let lib = "$x: 1;";
    for (load, shared) in [("@import 'lib';", true), ("@use 'lib' as *;", false)] {
        let source = format!("{load}\n@if true {{ $x: 2; $x: 3; }}\n@each $x in 1, 2 {{ $x: 4; }}\n@each $i in 1, 2 {{ $x: $i; }}\n.a {{ $x: 5; width: $x; }}\n.b {{ width: $x; }}");
        let now = Fixture::new(&[("_lib.scss", lib), ("main.scss", &source)]).now();
        let at = |q| ask(&now, "main.scss", &source, q).join(",");
        for q in ["|$x: 2", "|$x: 3", "|$x: $i"] {
            assert_eq!(at(q) == "_lib.scss:1:1 $x", shared, "{q}: {}", at(q));
        }
        assert!(at("|$x: 4").starts_with("main.scss:3:"));
        assert!(at("|$x: 5").starts_with("main.scss:5:"));
        let target = declared_in(&now, "_lib.scss", lib, "|$x");
        let changes = rename_references(&now, target, "$size", 1);
        let positions = listed_as(&now, &changes);
        assert!(changes.is_complete() && changes.obstacles.is_empty(), "{positions:?}");
        assert_eq!(positions.len(), if shared { 4 } else { 1 }, "{positions:?}");

        let source = format!("{load}\n$x: 7;\n.a {{ width: $x; }}");
        let now = Fixture::new(&[("_lib.scss", lib), ("main.scss", &source)]).now();
        let target = declared_in(&now, "_lib.scss", lib, "|$x");
        let changes = rename_references(&now, target, "$size", 1);
        assert_eq!(listed_as(&now, &changes), ["main.scss:2:1 $x", "main.scss:3:13 $x"]);
    }
}

#[test]
fn configuration_binds_the_slot_when_any_assignment_is_guarded() {
    use super::stored::{kept, reopen};
    use super::support::{everything, uses_of};
    use crate::engine::answers::Purpose;
    let src = "@use 'tone' with ($color: blue); .box { color: tone.$color; }";
    let guarded = "$color: null; $color: red !default;";
    let plain = "$color: null; $color: red;";
    let mut project = Fixture::new(&[("main.scss", src), ("_tone.scss", plain)]);
    for input in [Some(guarded), Some(plain), None, Some(guarded)] {
        let now = project.edit("_tone.scss", input);
        let target = "_tone.scss:1:1 $color";
        let points = |q| ask(&now, "main.scss", src, q).join(",") == target;
        assert_eq!(points("with (|$color"), input == Some(guarded));
        assert_eq!(points("tone.|$color"), input.is_some());
        if let Some(text) = input {
            let uses = uses_of(&now, "_tone.scss", text, "|$color", Purpose::Read);
            assert_eq!(uses.iter().any(|p| p == "main.scss:1:19 $color"), text == guarded, "{uses:?}");
        }
        let want = everything(&project.fresh());
        assert_eq!(everything(&now), want);
        assert_eq!(everything(&reopen(&project, &kept(&now)).0), want);
    }
}

#[test]
fn an_inferred_namespace_drops_the_leading_partial_marker() {
    let src = "@use './_theme'; .box { color: theme.$tone; }";
    let theme = "$tone: red;";
    let mut project = Fixture::new(&[("main.scss", src), ("_theme/_index.scss", theme)]);
    assert_eq!(ask(&project.now(), "main.scss", src, "theme.|$tone"), ["_theme/_index.scss:1:1 $tone"]);
    let with_file = project.edit("_theme.scss", Some(theme));
    assert_eq!(ask(&with_file, "main.scss", src, "theme.|$tone"), ["_theme.scss:1:1 $tone"]);
}

#[test]
fn a_css_import_evaluates_media_and_url_but_not_a_quoted_path() {
    use super::support::uses_of;
    use crate::engine::answers::Purpose;
    let src = r#"$bp: 40em;
$asset: logo;
@import 'print.css' screen and (min-width: $bp);
@import url('https://test/#{$asset}.css');
@import 'https://test/#{$asset}.css';"#;
    let now = Fixture::new(&[("main.scss", src)]).now();
    let list = |q| uses_of(&now, "main.scss", src, q, Purpose::Read);
    assert_eq!(list("|$bp"), ["main.scss:3:44 $bp"]);
    assert_eq!(list("|$asset"), ["main.scss:4:29 $asset"]);
}

#[test]
fn names_inside_interpolation_and_keyword_arguments_are_edited_together() {
    use super::support::declared_in;
    use crate::engine::answers::rename_references;
    let lib = "$ink_color: red; @mixin pen($edge) { border: $edge solid $ink-color; }";
    let main = r#"@use "lib" as theme;
.#{theme.$ink_color} { @include theme.pen($edge: 2px); #{theme.$ink-color}: blue; }"#;
    let now = Fixture::new(&[("main.scss", main), ("_lib.scss", lib)]).now();
    for (file, source, at, next, count) in [
        ("_lib.scss", lib, "|$ink_color", "$base", 4),
        ("_lib.scss", lib, "|pen", "line", 2),
        ("_lib.scss", lib, "|$edge", "$border", 3),
        ("main.scss", main, "as |theme", "tools", 4),
    ] {
        let list = rename_references(&now, declared_in(&now, file, source, at), next, 1);
        assert!(list.is_complete() && list.obstacles.is_empty(), "{at}: {:?}", super::support::listed_as(&now, &list));
        // The native list contains the uses; the public API adds the declaration.
        assert_eq!(list.sites.len() + 1, count, "{at}");
    }
}

#[test]
fn keyword_maps_and_unwritten_selectors_are_not_exact() {
    use super::support::declared_in;
    use crate::engine::answers::rename_references;
    let lib = "@mixin paint($color) { color: $color; } @mixin size($x) { width: $x; }";
    let text = r#"@use 'lib';
$x: a; $data: (color: red);
%base-#{$x} {}
.row { @include lib.paint($data...); @include lib.size(1); @extend %base-#{$x}; }"#;
    let now = Fixture::new(&[("main.scss", text), ("_lib.scss", lib)]).now();
    let list = |at| rename_references(&now, declared_in(&now, "_lib.scss", lib, at), "$tone", 1);
    assert!(!list("|$color").is_complete());
    assert!(list("|$x").is_complete());
    assert!(!ask(&now, "main.scss", text, "@extend %|base").join(",").contains("main.scss:"));
    assert_eq!(ask(&now, "main.scss", text, "@extend %base-#{|$x"), ask(&now, "main.scss", text, "|$x: a"));
}

#[test]
fn ordinary_rules_update_the_closest_non_global_variable_by_its_folded_name() {
    use super::support::{declared_in, listed_as};
    use crate::engine::answers::rename_references;
    let text = "$foo-bar: 0;\n.a { $foo-bar: 1;\n.b { $foo_bar: 2; width: $foo-bar; }\nheight: $foo_bar; }\n.c { width: $foo-bar; }";
    let now = Fixture::new(&[("main.scss", text)]).now();
    let outer = declared_in(&now, "main.scss", text, "|$foo-bar: 1");
    let edits = rename_references(&now, outer, "$new", 1);
    assert_eq!(listed_as(&now, &edits), ["main.scss:3:6 $foo_bar", "main.scss:3:26 $foo-bar", "main.scss:4:9 $foo_bar"]);
    assert!(edits.is_complete() && edits.obstacles.is_empty());
    assert_eq!(ask(&now, "main.scss", text, "|$foo_bar: 2"), ["main.scss:2:6 $foo-bar"]);
    assert_eq!(ask(&now, "main.scss", text, ".c { width: |$foo-bar"), ["main.scss:1:1 $foo-bar"]);
}

#[test]
fn hiding_a_forwarded_mixin_loses_the_call_even_if_the_clause_was_not_edited() {
    use super::support::declared_in;
    use crate::engine::answers::rename_references;
    let lib = "@mixin pad { padding: 1px; }";
    for (clause, blocked) in [("hide pad2", true), ("show pad", false)] {
        let api = format!("@forward 'lib' {clause};");
        let main = "@use 'api'; .a { @include api.pad; }";
        let now = Fixture::new(&[("_lib.scss", lib), ("_api.scss", &api), ("main.scss", main)]).now();
        let edits = rename_references(&now, declared_in(&now, "_lib.scss", lib, "|pad"), "pad2", 1);
        assert_eq!(!edits.obstacles.is_empty(), blocked, "{clause}");
    }
}

#[test]
fn a_placeholder_pattern_can_end_at_its_prefix_or_supply_a_longer_name() {
    use super::support::declared_in;
    use super::stored::{kept, reopen};
    use crate::engine::answers::{references, rename_references, Purpose};
    let names = "%card { a: b; } %card-large { c: d; } %tile { e: f; }";
    let pattern = "@use 'base'; $suffix: ''; %card#{$suffix} { x: y; } .x { @extend %card; }";
    let mut project = Fixture::new(&[("_base.scss", names), ("main.scss", pattern)]);
    for source in [Some(pattern), None, Some(pattern)] {
        let now = project.edit("main.scss", source);
        for g in [&now, &reopen(&project, &kept(&now)).0] {
            for at in ["%|card {", "%|card-large"] {
                let target = declared_in(g, "_base.scss", names, at);
                assert_eq!(references(g, target, Purpose::Read, 1).is_complete(), source.is_none(), "{at}");
                assert_eq!(rename_references(g, target, "button", 1).is_complete(), source.is_none(), "{at}");
            }
            let tile = declared_in(g, "_base.scss", names, "%|tile");
            assert!(references(g, tile, Purpose::Read, 1).is_complete());
            let rename = rename_references(g, tile, "card-new", 1);
            assert_eq!(rename.is_complete() && rename.obstacles.is_empty(), source.is_none());
        }
    }
}

#[test]
fn an_invalid_supports_condition_does_not_turn_a_pseudo_class_into_a_callable() {
    use super::support::declared_in;
    use crate::engine::answers::rename_references;
    for (gap, valid) in [("", true), (" ", false)] {
        let source = format!("@function has($x) {{ @return $x; }}\n@supports selector{gap}(:has(#{{has(5)}})) {{ .x {{ width: has(6); }} }}");
        let now = Fixture::new(&[("main.scss", &source)]).now();
        let target = declared_in(&now, "main.scss", &source, "function |has");
        let edits = rename_references(&now, target, "contains", 1);
        assert_eq!(edits.sites.len(), 2, "{source}");
        assert_eq!(edits.is_complete() && edits.obstacles.is_empty(), valid, "{source}");
    }
}

#[test]
fn extension_uses_all_visible_rules_but_not_a_fragment_of_an_interpolation() {
    use super::support::declared_in;
    use crate::engine::answers::{references, Purpose};
    let base = "%btn { a: b; }";
    let mixed = "@use 'base'; @use 'more'; .x { @extend %btn; }";
    let now = Fixture::new(&[("_base.scss", base), ("_more.scss", "@media screen { %btn { c: d; } }"), ("main.scss", mixed)]).now();
    let found = references(&now, declared_in(&now, "_base.scss", base, "%|btn"), Purpose::Read, 1);
    assert!(!found.is_complete());
    let source = "$suffix: ''; %btn {a:b;} %btn#{$suffix} {c:d;} #{$suffix}%btn {e:f;} .x { @extend %btn; }";
    let now = Fixture::new(&[("main.scss", source)]).now();
    let found = references(&now, declared_in(&now, "main.scss", source, "%|btn {a"), Purpose::Read, 1);
    assert!(!found.is_complete());
    assert_eq!(found.sites.len(), 1);
    assert_eq!(ask(&now, "main.scss", source, "@extend %|btn"), ["main.scss:1:15 btn"]);
}

#[test]
fn importers_lend_their_namespaces_and_prior_placeholders() {
    use super::stored::{kept, reopen};
    use super::support::everything;
    let part = ".x { @extend %btn; w: meta.get-function(1px); }";
    let entry = "@use 'helpers' as meta; @import 'base'; @import 'part';";
    let mut project = Fixture::new(&[("_part.scss", part), ("_base.scss", "%btn { a:b; }"),
        ("_helpers.scss", "@function get-function($x) { @return $x; }"), ("main.scss", entry)]);
    for (file, wanted) in [(Some(entry), true), (Some("@use 'base'; @use 'part';"), false), (Some(entry), true)] {
        let now = project.edit("main.scss", file);
        let at = |q| ask(&now, "_part.scss", part, q).join(",");
        assert_eq!(at("%|btn") == "_base.scss:1:2 btn", wanted, "{}", at("%|btn"));
        assert_eq!(at("meta.|get-function") == "_helpers.scss:1:11 get-function", wanted, "{}", at("meta.|get-function"));
        let expected = everything(&project.fresh());
        assert_eq!(everything(&now), expected);
        assert_eq!(everything(&reopen(&project, &kept(&now)).0), expected);
    }
}

#[test]
fn a_missing_legacy_load_opens_its_scope_and_every_candidate() {
    use super::support::declared_in;
    use crate::engine::answers::{references, Purpose};
    for (load, complete) in [("@import 'missing';", false), ("@use 'missing';", true)] {
        let file = format!("{load} $x: 1; @import 'buttons';");
        let now = Fixture::new(&[("main.scss", &file), ("_buttons.scss", ".b { w: $x; }")]).now();
        let found = references(&now, declared_in(&now, "main.scss", &file, "|$x"), Purpose::Read, 1);
        assert_eq!(found.is_complete(), complete, "{file}");
    }
    let files = [("_lib.import.scss", "$a: 1;"), ("lib.import.scss", "$b: 2;"), ("main.scss", "@import 'lib'; .a { w: $a; }")];
    let now = Fixture::new(&files).now();
    for (file, text) in &files[..2] {
        let found = references(&now, declared_in(&now, file, text, "|$"), Purpose::Read, 1);
        assert!(!found.is_complete(), "{file}");
    }
}

#[test]
fn renamed_members_only_collide_where_their_names_meet() {
    use super::support::{declared_in, file_id};
    use crate::engine::answers::{rename_references, DoubtKind};
    let src = "$primary: red;";
    for (load, other, blocked) in [
        ("@use 'source' as *;", "@use 'other' as *;", true),
        ("@use 'source' as *;", "@use 'other';", false),
        ("@use 'source';", "@use 'other' as *;", false),
        ("@import 'source';", "@import 'other';", true),
        ("@forward 'source';", "@forward 'other';", true),
        ("@forward 'source' show $gap;", "@forward 'other';", true),
        ("@forward 'source' hide $gap;", "@forward 'other';", false),
    ] {
        let file = format!("{load} {other}");
        let g = Fixture::new(&[("_source.scss", src), ("_other.scss", "$gap: 1;"), ("main.scss", &file)]).now();
        let own = declared_in(&g, "_source.scss", src, "|$primary");
        let found = rename_references(&g, own, "$gap", 1);
        assert_eq!(!found.obstacles.is_empty(), blocked, "{file}: {:?}", found.obstacles);
        if blocked {
            let other = file_id(&g, "_other.scss");
            assert!(found.obstacles.iter().any(|o| o.file == other && o.kind == DoubtKind::Taken), "{file}");
        }
    }
}

#[test]
fn a_parameter_can_capture_a_forwarded_name_only_at_a_bare_read() {
    use super::support::{declared_in, file_id};
    use crate::engine::answers::{rename_references, DoubtKind};
    let src = "$primary: red;";
    for (load, key, blocked) in [("as *", "$theme-primary", true), ("", "api.$theme-primary", false)] {
        let text = format!("@use 'api' {load}; @mixin m($theme_gap) {{ color: {key}; }}");
        let g = Fixture::new(&[("_source.scss", src), ("_api.scss", "@forward 'source' as theme-*;"), ("main.scss", &text)]).now();
        let own = declared_in(&g, "_source.scss", src, "|$primary");
        let found = rename_references(&g, own, "$gap", 1);
        assert!(!found.sites.is_empty());
        assert_eq!(!found.obstacles.is_empty(), blocked, "{text}");
        if blocked {
            let consumer = file_id(&g, "main.scss");
            assert!(found.obstacles.iter().any(|o| o.file == consumer && o.kind == DoubtKind::Captured));
        }
    }
}

#[test]
fn becoming_private_keeps_legacy_reads_but_loses_namespace_access() {
    use super::support::{declared_in, file_id};
    use crate::engine::answers::{rename_references, DoubtKind};
    let src = "$x: red !default;";
    for (file, blocked) in [
        ("@use 'lib'; .a { w: lib.$x; }", true),
        ("@import 'lib'; .a { w: $x; }", false),
        ("@use 'lib' with ($x: blue);", true),
    ] {
        let g = Fixture::new(&[("_lib.scss", src), ("main.scss", file)]).now();
        let own = declared_in(&g, "_lib.scss", src, "|$x");
        let found = rename_references(&g, own, "$-tone", 1);
        assert_eq!(!found.obstacles.is_empty(), blocked, "{file}");
        if blocked {
            let consumer = file_id(&g, "main.scss");
            assert!(found.obstacles.iter().any(|o| o.file == consumer && o.kind == DoubtKind::Hidden));
        }
    }
}

#[test]
fn taken_forwarded_spelling_is_not_safe() {
    use super::support::declared_in;
    use crate::engine::answers::rename_references;
    let lib = "$color: red;";
    let api = r#"@forward 'lib' as ui-*; $ui-border: 1;"#;
    let now = Fixture::new(&[("_lib.scss", lib), ("api.scss", api)]).now();
    let target = declared_in(&now, "_lib.scss", lib, "|$color");
    assert!(!rename_references(&now, target, "$border", 1).obstacles.is_empty());
    assert!(rename_references(&now, target, "$accent", 1).obstacles.is_empty());
}

#[test]
fn only_a_possible_use_in_the_project_keeps_a_sass_list_open() {
    use super::support::declared_in;
    use crate::engine::answers::rename_references;
    let root = r#"@use 'sass:map';
$shade: red !default;
$menu: (shade: blue);
.entry { color: $shade; background: map.get($menu, "shade"); }"#;
    let mut project = Fixture::new(&[("entry.scss", root), ("other.scss", ".other { color: $another; }")]);
    for (other, complete) in [(None, true), (Some(".other { color: $shade; }"), false),
        (Some("$shade: blue; .other { color: $shade; }"), true)] {
        let now = project.edit("other.scss", other);
        let list = rename_references(&now, declared_in(&now, "entry.scss", root, "|$shade"), "$tone", 1);
        assert_eq!(list.is_complete(), complete, "{other:?}: {:?}", super::support::listed_as(&now, &list));
        assert_eq!(list.sites.len(), 1);
        if complete { assert!(list.obstacles.is_empty()); }
    }
}

#[test]
fn a_comment_before_a_declaration_documents_it() {
    let text = "/** Centers it. */\n@mixin center { color: red; }\n// Twice.\n// Of a length.\n@function twice($x) { @return $x * 2; }\n\
        // The gap.\n$gap: 1px; // about the gap\n$other: 2px;\n";
    let g = Fixture::new(&[("a.scss", text)]).now();
    let facts = g.facts(super::support::file_id(&g, "a.scss")).unwrap();
    let docs: Vec<_> = facts.decls.iter().map(|(_, decl)| (facts.text(decl.name), decl.doc.as_deref())).collect();
    let wanted = [("center", Some("Centers it.")), ("twice", Some("Twice.\nOf a length.")), ("$x", None), ("$gap", Some("The gap.")), ("$other", None)];
    assert_eq!(docs, wanted);
}

#[test]
fn a_function_of_sass_itself_is_no_use_of_an_own_one() {
    use super::support::declared_in;
    use crate::engine::answers::{references, Purpose};
    let own = "@function div($n) { @return $n; }\n@function get($n) { @return $n; }\n";
    for (source, complete) in [
        ("@use 'sass:math';\n@use 'sass:map';\n.a { width: math.div(1, 2); height: map.get((a: 1), a); }", true),
        ("@use 'sass:math' as m;\n@use 'sass:map' as n;\n.a { width: m.div(1, 2); height: n.get((a: 1), a); }", true),
        // A package that nobody has read can forward them.
        ("@use 'vendor/kit';\n.a { width: kit.div(1); height: kit.get(1); }", false),
    ] {
        let g = Fixture::new(&[("_own.scss", own), ("a.scss", source)]).now();
        for at in ["@function |div", "@function |get"] {
            let found = references(&g, declared_in(&g, "_own.scss", own, at), Purpose::Read, 1);
            assert_eq!((found.is_complete(), found.sites.len()), (complete, 0), "{at} beside {source}");
        }
    }
}

#[test]
fn only_executed_reflection_can_observe_a_local() {
    use super::support::declared_in;
    use crate::engine::answers::{references, Purpose};
    for (source, at, partial) in [
        (".x { w: function-exists('f'); @function f() { @return 1; } }", "@function |f", false),
        (".x { @function f() { @return 1; } w: function-exists('f'); }", "@function |f", true),
        (".x { @mixin f { w: 1; } y: function-exists('f'); }", "@mixin |f", false),
        (".x { @mixin f { w: 1; } y: mixin-exists('f'); }", "@mixin |f", true),
        (".x { $f: red; w: global-variable-exists('f'); }", "|$f", false),
        (".x { $f: red; w: variable-exists('f'); }", "|$f", true),
        (".x { w: f(2); } @function f($x) { @return $x; }", "@function |f", false),
        ("@mixin m { w: f(2); } @function f($x) { @return $x; } .x { @include m; }", "@function |f", true),
    ] {
        let g = Fixture::new(&[("a.scss", source)]).now();
        let found = references(&g, declared_in(&g, "a.scss", source, at), Purpose::Read, 1);
        assert_eq!(!found.is_complete(), partial, "{source}");
    }
}

#[test]
fn selector_conditions_do_not_call_functions_except_inside_interpolation() {
    use super::support::uses_of;
    use crate::engine::answers::Purpose;
    let text = "@function selector($n) { @return 1px; }\n@function has($n) { @return $n; }\n@supports selector(:has(*)) { .a { w: has(1); } }\n@if selector(8) { .b { w: 1; } }";
    let now = Fixture::new(&[("a.scss", text)]).now();
    assert_eq!(uses_of(&now, "a.scss", text, "function |selector", Purpose::Read), ["a.scss:4:5 selector"]);
    assert_eq!(uses_of(&now, "a.scss", text, "function |has", Purpose::Read), ["a.scss:3:39 has"]);
}

#[test]
fn string_lookups_and_reserved_function_names_prevent_unsafe_changes() {
    use super::support::declared_in;
    use crate::engine::answers::rename_references;
    let code = r#"@use "sass:meta";
@function scale_num($x) { @return $x; }
@function other() { @return meta.get-function("scale-num"); }
.a { top: scale_num(1); }"#;
    let now = Fixture::new(&[("main.scss", code)]).now();
    let f = |name, new| rename_references(&now, declared_in(&now, "main.scss", code, name), new, 1);
    assert!(!f("|scale_num", "unit-size").is_complete());
    let custom = r#"@function variable-exists($key) { @return false; }
$shade: red; .card { color: $shade; ready: variable-exists('shade'); }"#;
    let now = Fixture::new(&[("name.scss", custom)]).now();
    let shade = declared_in(&now, "name.scss", custom, "|$shade");
    assert!(rename_references(&now, shade, "$tint", 1).is_complete());
    for name in ["scale-num", "map_get", "rgba", "var", "calc"] {
        assert!(!f("|other", name).obstacles.is_empty(), "{name}");
    }
}

#[test]
fn a_word_of_css_at_file_level_declares_no_variable() {
    for line in ["$i: url('a.png');", "$i: url(a.png);", "$i: if($tone == red, 1px, 2px);", "$i: (a: url('a.png'));",
        "@import url('https://test/a.css');", "@font-face { src: url(a.woff); }", "@keyframes spin { from { top: 0; } }"] {
        let text = format!("$tone: red;\n{line}\n$after: blue;\n.x {{ color: $after; }}");
        let now = Fixture::new(&[("main.scss", &text)]).now();
        assert_eq!(ask(&now, "main.scss", &text, "color: |$after"), ["main.scss:3:1 $after"], "{line}");
        let list = super::support::uses_of(&now, "main.scss", &text, "|$after: blue", crate::engine::answers::Purpose::Read);
        assert_eq!(list, ["main.scss:4:13 $after"], "{line}");
    }
}

#[test]
fn a_global_block_exports_nothing_and_leaves_the_local_class_alone() {
    let app = "import s from './a.module.EXT'; const out = [s.title, s.ant, s.own, s.deep, s.wrap];";
    for (ext, global) in [("scss", true), ("less", true), ("css", false)] {
        let app = app.replace("EXT", ext);
        let file = format!("a.module.{ext}");
        for head in [".wrap { :global {", ".wrap { &:global {", ".wrap :global { .own {", ":global .wrap { .own {"] {
            if !global && head.contains('&') { continue; }
            let text = format!("{head} .title {{}} .ant {{}} :local .own {{ .deep {{}} }} }} }}\n.title {{}}\n");
            let now = Fixture::new(&[("use.ts", &app), (&file, &text)]).now();
            let at = |q| ask(&now, "use.ts", &app, q).join(",");
            assert_eq!(at("s.|title") == format!("{file}:2:2 title"), global, "{text} {}", at("s.|title"));
            assert_eq!(at("s.|ant").contains(&file), !global, "{text} {}", at("s.|ant"));
            assert!(at("s.|own").contains(&file) && at("s.|deep").contains(&file), "{text}");
            if ext == "scss" {
                assert_eq!(ask(&now, &file, &text, "} .|ant"), [format!("{file}:1:{} ant", text.find("ant").unwrap() + 1)]);
            }
        }
    }
}

#[test]
fn a_mixin_from_the_importers_has_its_uses_unless_they_disagree() {
    use super::support::{declared_in, listed_as};
    use crate::engine::answers::rename_references;
    let kit = "@mixin row { a: b; } @function half($n) { @return $n * .5; }";
    let grid = ".x { @include row; w: half(2); }";
    let main = "@import 'kit', 'grid';";
    for (other, same) in [("", true), ("@import 'kit'; @import 'grid';", true), ("@mixin row { c: d; } @function half($n) { @return 1; } @import 'grid';", false)] {
        let now = Fixture::new(&[("_kit.scss", kit), ("_grid.scss", grid), ("main.scss", main), ("other.scss", other)]).now();
        for (own, site) in [("@mixin |row", "_grid.scss:1:15 row"), ("@function |half", "_grid.scss:1:23 half")] {
            let found = rename_references(&now, declared_in(&now, "_kit.scss", kit, own), "other-name", 1);
            let list = listed_as(&now, &found);
            assert_eq!(found.is_complete() && found.obstacles.is_empty(), same, "{other}: {list:?}");
            assert_eq!(found.sites.len() == 1 && list[0] == site, same, "{other}: {list:?}");
        }
    }
}

#[test]
fn a_body_reads_what_the_entry_loads_later_but_a_rule_does_not() {
    use super::stored::{kept, reopen};
    use super::support::everything;
    let part = "@function twice($n: $gap) { @return $n + $gap; }\n@mixin pad { a: $gap; @include later; }\n.x { b: $gap; }";
    let mut project = Fixture::new(&[("_hover.scss", part), ("_vars.scss", "$gap: 1px; @mixin later {}"), ("main.scss", "@import 'hover', 'vars';"),
        ("_more.scss", "$gap: 2px; @mixin later {}")]);
    for (main, target) in [("@import 'hover', 'vars';", "_vars.scss:1:1 $gap"), ("@import 'hover'; $gap: 3px;", "main.scss:1:18 $gap"),
        ("@import 'vars', 'hover', 'more';", "_vars.scss:1:1 $gap"), ("@import 'hover', 'vars', 'more';", "one of")] {
        let now = project.edit("main.scss", Some(main));
        let at = |q| ask(&now, "_hover.scss", part, q).join(",");
        for read in ["$n: |$gap", "$n + |$gap", "a: |$gap"] { assert!(at(read).starts_with(target), "{main} {read}: {}", at(read)); }
        assert_eq!(at("b: |$gap").contains(".scss:"), main.starts_with("@import 'vars'"), "{main}: {}", at("b: |$gap"));
        // The second mixin of a name takes the place of the first, which a variable never does.
        assert_eq!(at("include |later").starts_with("_vars.scss:"), main.contains("vars") && !main.contains("more"), "{main}: {}", at("include |later"));
        let want = everything(&project.fresh());
        assert_eq!(everything(&now), want);
        assert_eq!(everything(&reopen(&project, &kept(&now)).0), want);
    }
}

#[test]
fn a_written_variable_is_where_its_own_name_leads_beside_a_lost_load() {
    use super::support::{declared_in, file_id, listed_as};
    use crate::engine::answers::{definition, references, Answer, Declared, Purpose};
    let lib = "$gap: 9px;";
    for (load, lib_name, sure) in [("@import '~kit/functions';", "_other.scss", true), ("@use '@kit/theme' as *;", "_other.scss", true),
        ("@import 'kit/functions';", "src/kit/_functions.scss", false)] {
        let text = format!("{load}\n$gap: 4px;\n$wide: $gap * 2;\n.x {{ margin: $gap; }}");
        let now = Fixture::new(&[("a.scss", &text), (lib_name, lib)]).now();
        let (file, own) = (file_id(&now, "a.scss"), declared_in(&now, "a.scss", &text, "|$gap: 4px"));
        assert!(matches!(definition(&now, file, 2, 1), Answer::Found(Declared { file: at, decl }, ..) if at == file && decl == own.decl), "{load}");
        let list = references(&now, own, Purpose::Read, 1);
        assert!(!list.is_complete(), "{load}");
        assert_eq!(list.sites.len(), if sure { 2 } else { 0 }, "{load}: {:?}", listed_as(&now, &list));
    }
    let part = "$value: 99 !default;\n.a { w: $value; }";
    let now = Fixture::new(&[("main.scss", "$value: 17; @import 'part';"), ("_part.scss", part)]).now();
    let (file, own) = (file_id(&now, "_part.scss"), declared_in(&now, "_part.scss", part, "|$value"));
    for (line, column) in [(1, 1), (2, 9)] {
        assert!(matches!(definition(&now, file, line, column), Answer::Likely(to, _) if to == own), "{line}");
    }
    assert!(!references(&now, own, Purpose::Read, 1).is_complete());
    // A sheet that the entry loads before the partial has set it for every entry that loads both.
    let now = Fixture::new(&[("main.scss", "@import 'set', 'part';"), ("_set.scss", "$value: 17;"), ("_part.scss", part)]).now();
    let set = declared_in(&now, "_set.scss", "$value: 17;", "|$value");
    assert!(matches!(definition(&now, file_id(&now, "_part.scss"), 2, 9), Answer::Likely(to, _) if to == set));
}

#[test]
fn a_suffix_of_the_parent_selector_is_a_name_of_its_own() {
    use super::support::declared_in;
    use crate::engine::answers::{references, Purpose};
    let text = ".card { &__title {} &--big:hover {} &.on {} &#{$x}__y {} .b & {} @at-root &__root {} }";
    let app = "import s from './card.module.scss'; s.__title;";
    let now = Fixture::new(&[("card.module.scss", text), ("use.ts", app)]).now();
    for (at, name) in [("&|__title", "card.module.scss:1:10 __title"), ("&|--big", "card.module.scss:1:22 --big"), ("&|__root", "card.module.scss:1:76 __root")] {
        assert_eq!(ask(&now, "card.module.scss", text, at), [name]);
        assert!(!references(&now, declared_in(&now, "card.module.scss", text, at), Purpose::Read, 1).is_complete());
    }
    let facts = now.facts(super::support::file_id(&now, "card.module.scss")).unwrap();
    let names: Vec<_> = facts.decls.iter().map(|(_, decl)| facts.text(decl.name)).collect();
    assert_eq!(names, ["card", "__title", "--big", "on", "b", "__root"]);
    assert!(!ask(&now, "use.ts", app, "s.|__title").join(",").contains(".scss:"));
}

#[test]
fn a_bare_call_of_sass_or_css_is_no_use_of_an_unrelated_function() {
    use super::support::{declared_in, listed_as};
    use crate::engine::answers::rename_references;
    let own = "@function div($n) { @return $n; }\n@function scale($n) { @return $n; }\n@function floor($n) { @return $n; }";
    // Dart Sass runs its own `div` after `as *`, writes `scale(1)` as CSS, and runs the one of `own` only where that is loaded.
    for (source, used) in [
        ("@use 'sass:math' as *;\n.a { w: div(4, 2); x: floor(1.5); }\n@mixin m { w: div(1, 2); }", false),
        (".a { transform: scale(1); w: div(1); x: floor(1.5); }", false),
        ("@use 'own' as *;\n.a { transform: scale(1); w: div(1); x: floor(1.5); }", true),
    ] {
        let g = Fixture::new(&[("_own.scss", own), ("a.scss", source)]).now();
        for at in ["@function |div", "@function |scale", "@function |floor"] {
            let found = rename_references(&g, declared_in(&g, "_own.scss", own, at), "other", 1);
            let list = listed_as(&g, &found);
            assert!(found.is_complete() && found.obstacles.is_empty(), "{at} beside {source}: {list:?}");
            assert_eq!(!found.sites.is_empty(), used, "{at} beside {source}: {list:?}");
        }
    }
}
