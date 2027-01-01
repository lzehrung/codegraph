//! A SwiftPM target takes a source directory as a whole, under its module
//! name. Keep these clauses on the manifest, never on the files it groups.
use super::*;

fn arguments(call: Node) -> Option<Node> {
    child(call, "call_suffix").and_then(|suffix| child(suffix, "value_arguments"))
}

fn argument<'t>(b: &Builder, args: Node<'t>, label: &str) -> Option<Node<'t>> {
    parts(args).find(|part| named(*part).is_some_and(|name| b.text(name) == label))
}

fn literal<'s>(b: &Builder<'s>, arg: Node) -> Option<&'s str> {
    let value = arg.child_by_field_name("value")?;
    if value.kind() != "line_string_literal" || value.named_child_count() != 1 { return None; }
    child(value, "line_str_text").map(|word| b.text(word))
}

pub(super) fn targets(b: &mut Builder, root: Node) {
    for decl in parts(root).filter(|node| node.kind() == "property_declaration") {
        let Some(package) = decl.child_by_field_name("value") else { continue };
        if !first_part(package).is_some_and(|name| b.text(name) == "Package") { continue; }
        let Some(list) = arguments(package).and_then(|args| argument(b, args, "targets")) else { continue };
        let Some(array) = child(list, "array_literal") else { continue };
        for call in parts(array).filter(|node| node.kind() == "call_expression") {
            let Some(head) = first_part(call) else { continue };
            let folder = match b.text(head) {
                ".target" | ".executableTarget" => "Sources",
                ".testTarget" => "Tests",
                _ => continue,
            };
            let Some(args) = arguments(call) else { continue };
            let Some(name) = argument(b, args, "name").and_then(|arg| literal(b, arg)) else { continue };
            // A computed path or a restricted source set proves no directory membership.
            if argument(b, args, "exclude").is_some() || argument(b, args, "sources").is_some() { continue; }
            let from = match argument(b, args, "path") {
                Some(arg) => {
                    let Some(path) = literal(b, arg) else { continue };
                    if path.starts_with('/') || path.split('/').any(|part| part == "..") { continue; }
                    path.into()
                }
                None => format!("{folder}/{name}").into(),
            };
            // A target sets a package boundary. It does not bind a name
            // or make the manifest depend on a directory.
            let mut target = Import::new(from, ImportKind::Around, b.scope());
            target.local = Some(b.name(name));
            target.place = b.span(call).start;
            // Unlike a source-level import this introduces no identifier in the manifest's scope.
            b.facts.imports.push(target);
        }
    }
}
