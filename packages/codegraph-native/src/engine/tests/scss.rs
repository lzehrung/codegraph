//! SCSS names have different owners even when all their letters are the same.

use super::support::{ask, Fixture};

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
    assert_eq!(got(&alone), ["one of _body.scss:1:1 $mode"]);
    assert_eq!(ask(&alone, "_body.scss", body, ".|light-blue"), ["_body.scss:1:21 light-blue"]);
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
    assert_eq!(go(&now, "|paint"), ["one of _paint.scss:1:8 paint"]);
    assert!(!go(&now, "|later").join(",").contains("_later.scss:"));
    let moved = project.edit("main.scss", Some("@import 'visual', 'kit';"));
    assert!(!go(&moved, "|paint").join(",").contains("_paint.scss:"));
}

#[test]
fn configuration_does_not_target_an_earlier_unguarded_write() {
    let src = "@use 'tone' with ($color: blue); .box { color: tone.$color; }";
    let now = Fixture::new(&[("main.scss", src), ("_tone.scss", "$color: null; $color: red !default;")]).now();
    assert!(!ask(&now, "main.scss", src, "with (|$color").join(",").contains("_tone.scss:1:1 "));
    assert_eq!(ask(&now, "main.scss", src, "tone.|$color"), ["_tone.scss:1:1 $color"]);
}
