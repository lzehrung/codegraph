//! What names mean, one small project for each form, each with something of the same name that is not meant.

use super::super::support::{ask, Fixture};
use crate::engine::generation::Generation;

/// Asks for names, each by its file and a quote with a `|` in front of it. The answer is a quote of the declaration, whose
/// file is the first that has it, or what else is known. A likely answer has a `~` in front.
pub(super) fn check(files: &[(&str, &str)], expected: &[(&str, &str, &str)]) {
    let now = Fixture::new(files).now();
    for (path, quote, declared) in expected {
        assert_eq!(meant(&now, files, path, quote), shown(files, declared), "{path}: {quote}");
    }
}

fn text<'t>(files: &[(&str, &'t str)], path: &str) -> &'t str {
    files.iter().find(|(own, _)| *own == path).unwrap().1
}

fn meant(now: &Generation, files: &[(&str, &str)], path: &str, quote: &str) -> String {
    let found = ask(now, path, text(files, path), quote).join(" and ");
    // The other parts of a thing are left out, and what it could be is a likely answer.
    let first = found.split(" + ").next().unwrap_or_default().to_string();
    match first.strip_prefix("one of ") {
        Some(_) => likely(now, files, path, quote),
        None if first.starts_with("Unresolved") => likely(now, files, path, quote),
        None => first,
    }
}

fn likely(now: &Generation, files: &[(&str, &str)], path: &str, quote: &str) -> String {
    use super::super::support::{describe, file_id, offset_of};
    let file = file_id(now, path);
    let mut roles = now.facts(file).unwrap().uses_at(offset_of(path, text(files, path), quote));
    let found = roles.find_map(|id| now.likely(file, id));
    found.map_or("open".into(), |found| format!("~{}", describe(now, file, found)))
}

fn shown(files: &[(&str, &str)], declared: &str) -> String {
    let (likely, quote) = declared.strip_prefix('~').map_or(("", declared), |quote| ("~", quote));
    let plain = quote.replacen('|', "", 1);
    let Some((path, text)) = files.iter().find(|(_, text)| quote.contains('|') && text.contains(&plain)) else {
        assert!(!quote.contains('|'), "nobody declares {quote}");
        return declared.into();
    };
    let start = text.find(&plain).unwrap() + quote.find('|').unwrap();
    let line = text[..start].matches('\n').count() + 1;
    let column = start - text[..start].rfind('\n').map_or(0, |at| at + 1) + 1;
    let name: String = text[start..].chars().take_while(|each| each.is_alphanumeric() || *each == '_').collect();
    format!("{likely}{path}:{line}:{column} {name}")
}

#[test]
fn the_last_definition_of_a_macro_counts() {
    let main = "#include \"kit.h\"
#define ROW(a) (a)
int first = ROW(1);
#undef ROW
#define ROW(a) (a + 1)
int second = ROW(2), LIMIT = 3;
#if defined WIDE
#define SIZE 8
#elif defined(__GNUC__) && defined(TALL)
#define SIZE 7
#else
#define SIZE 4
int inside = SIZE;
#endif
int third = SIZE;
int fourth = TWICE(LIMIT) + TWICE;
";
    let kit = "#ifndef KIT_H\n#define KIT_H\n#define TWICE(a) (2 * (a))\nextern int TWICE;\n#endif\n";
    let files = [("kit.h", kit), ("main.c", main), ("other.c", "#define LIMIT 9\n#define ROW(a) 0\nint SIZE;\n")];
    check(&files, &[
        ("main.c", "first = |ROW(1)", "#define |ROW(a) (a)\n"),
        ("main.c", "second = |ROW(2)", "#define |ROW(a) (a + 1)"),
        ("main.c", "inside = |SIZE", "#define |SIZE 4"),
        ("main.c", "third = |SIZE", "~#define |SIZE 4"),
        ("main.c", "|TWICE(LIMIT)", "#define |TWICE(a)"),
        // Without brackets it is the variable, and nobody here includes the other file.
        ("main.c", "+ |TWICE;", "extern int |TWICE"),
        ("main.c", "TWICE(|LIMIT)", ", |LIMIT = 3"),
        ("main.c", "#undef |ROW", "#define |ROW(a) (a)\n"),
    ]);
}

#[test]
fn a_type_of_another_build_is_only_likely() {
    let kit = "#if defined WIDE\n#ifdef _WIN32\ntypedef WCHAR letter;\n#else\n#error no\n#endif\n#else\ntypedef char letter;\n#endif\n";
    let files = [("kit.h", kit), ("main.c", "#include \"kit.h\"\nletter first;\n")];
    check(&files, &[("main.c", "|letter first", "~typedef char |letter")]);
}
