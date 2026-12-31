//! Spellings and owners the JVM exposes, separate from Kotlin's own scopes.
use crate::engine::facts::flags::jvm as marks;
use super::*;

pub(super) fn jvm_name(call: Node) -> Option<Node> {
    let arg = child(call, "value_arguments").and_then(first_part)?;
    let literal = child(arg, "string_literal")?;
    if literal.named_child_count() != 1 {
        return None;
    }
    child(literal, "string_content")
}

impl Kotlin<'_, '_> {
    pub(super) fn project(&mut self, decl: DeclId, node: Node) {
        let d = &self.b.facts.decls[decl];
        if d.flags.has(Flags::LOCAL | Flags::PRIVATE) {
            return;
        }
        let mut flags = d.flags;
        let owner = flags.has(Flags::MEMBER).then_some(d.container);
        let method = d.kind == DeclKind::Function;
        let name = d.name;
        let mut read = None;
        let mut write = None;
        let mut field = node.kind() == "enum_entry" || modified(node, self.b, "const");
        let mut forward = false;
        // The grammar can put a second accessor's annotations in an ERROR
        // immediately before the setter after an expression-bodied getter.
        let holders = std::iter::once(node).chain(parts(node).filter(|p| matches!(p.kind(), "setter" | "getter")));
        for (holder, a) in holders.flat_map(|h| {
            let modifiers = child(h, "modifiers").or_else(|| {
                if h.kind() == "setter" {
                    h.prev_named_sibling().filter(|s| s.is_error())
                } else {
                    None
                }
            });
            modifiers.into_iter().flat_map(parts).filter(|a| a.kind() == "annotation").map(move |a| (h, a))
        }) {
            let call = child(a, "constructor_invocation").unwrap_or(a);
            let Some(ty) = child(call, "user_type").and_then(|t| parts(t).last()) else { continue };
            match self.b.text(ty) {
                "JvmName" => {
                    let Some(value) = jvm_name(call) else {
                        return;
                    };
                    let value = Some(self.b.text(value));
                    if holder.kind() == "setter"
                        || child(a, "use_site_target").is_some_and(|t| self.b.text(t) == "set:")
                    {
                        write = value;
                    } else {
                        read = value;
                    }
                }
                "JvmStatic" => forward = true,
                "JvmField" => field = true,
                "JvmOverloads" => flags |= Flags::OPTIONAL,
                "JvmSynthetic" => return,
                _ => {}
            }
        }
        let outer = self.companion_of;
        if owner.is_none()
            || forward && outer.is_none()
            || field
                && outer.is_none()
                && self.b.facts.scopes[d.scope]
                    .decl
                    .is_some_and(|id| marks::value_type(self.b.facts.decls[id].flags))
        {
            flags |= Flags::STATIC;
        }
        if modified(node, self.b, "lateinit")
            && !parts(node).any(|p| p.kind() == "setter" && modified(p, self.b, "private"))
        {
            // A public lateinit property has a JVM field as well as accessors.
            // A companion's storage belongs to the enclosing class.
            let singleton =
                self.b.facts.scopes[d.scope].decl.is_some_and(|id| marks::value_type(self.b.facts.decls[id].flags));
            self.b.facts.projections.push(Projection {
                decl,
                owner: outer.or(owner),
                name,
                usage: Usage::Either,
                flags: if singleton || outer.is_some() { flags | Flags::STATIC } else { flags },
                spelling: ProjectedSpelling::Source,
            });
        }
        let source = self.b.facts.text(name).trim_matches('`').to_owned();
        let annotation = node.kind() == "class_parameter"
            && node
                .parent()
                .and_then(|n| n.parent())
                .and_then(|n| n.parent())
                .is_some_and(|n| modified(n, self.b, "annotation"));
        let mut add = |name: &str, usage| {
            let name = self.b.name(name);
            let pinned = if usage == Usage::Call(Some(1)) { write.is_some() } else { read.is_some() };
            let spelling = if pinned {
                ProjectedSpelling::Pinned
            } else if usage == Usage::Either {
                ProjectedSpelling::Source
            } else {
                ProjectedSpelling::Derived
            };
            let view = Projection { decl, owner, name, usage, flags, spelling };
            if let Some(ty) = outer.filter(|_| forward || field) {
                self.b.facts.projections.push(Projection { owner: Some(ty), flags: flags | Flags::STATIC, ..view });
            }
            if !field || outer.is_none() {
                self.b.facts.projections.push(view);
            }
        };
        if method || field {
            add(read.unwrap_or(&source), Usage::Either);
            return;
        }
        if annotation {
            add(&source, Usage::Call(Some(0)));
            return;
        }
        let Some(first) = source.chars().next() else { return };
        let cap = format!("{}{}", first.to_uppercase(), &source[first.len_utf8()..]);
        let boolean = source.strip_prefix("is").filter(|s| s.starts_with(|c: char| !c.is_lowercase()));
        let getter = boolean.map_or_else(|| format!("get{cap}"), |_| source.clone());
        add(read.unwrap_or(&getter), Usage::Call(Some(0)));
        if has(node, "var") {
            let setter = format!("set{}", boolean.unwrap_or(&cap));
            add(write.unwrap_or(&setter), Usage::Call(Some(1)));
        }
    }
}
