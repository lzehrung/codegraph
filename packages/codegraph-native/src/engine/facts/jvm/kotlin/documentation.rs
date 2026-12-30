//! KDoc links and tag subjects are interpreted in the scope of the declaration.
use super::*;

fn links(text: &str) -> Vec<(Range<usize>, bool)> {
    let mut links = Vec::new();
    if !text.starts_with("/**") {
        return links;
    }
    let mut code = false;
    for (at, mark) in text.match_indices(['[', '@', '`']) {
        if mark == "`" {
            code = !code;
            continue;
        }
        if code {
            continue;
        }
        let rest = &text[at + 1..];
        let mut path = if mark == "[" {
            if text[..at].ends_with('\\') {
                continue;
            }
            rest
        } else {
            let tag = rest.split_whitespace().next().unwrap_or_default();
            if !matches!(tag, "param" | "property" | "throws" | "exception" | "see" | "sample") {
                continue;
            }
            rest[tag.len()..].trim_start()
        };
        let first = links.len();
        while let Some(name) = identifier(path) {
            let offset = text.len() - path.len();
            links.push((offset..offset + name.len(), links.len() == first));
            path = &path[name.len()..];
            let Some(next) = path.strip_prefix('.') else {
                break;
            };
            path = next;
        }
        // Markdown [caption](url) or [caption][symbol]: the caption is not a reference.
        if mark == "[" && (!path.starts_with(']') || path[1..].starts_with(['(', '['])) {
            links.truncate(first);
        }
    }
    links
}

pub(crate) fn names_in_comment(text: &str) -> Vec<Range<usize>> {
    links(text).into_iter().map(|(range, _)| range).collect()
}

impl Kotlin<'_, '_> {
    pub(super) fn documented(&mut self, node: Node, scope: ScopeId) {
        let comment = std::iter::successors(node.prev_named_sibling(), |prev| prev.prev_named_sibling())
            .take_while(|part| part.is_extra())
            .find(|part| part.kind() == "block_comment" && self.b.text(*part).starts_with("/**"));
        let Some(comment) = comment else { return };
        let words = links(self.b.text(comment));
        if words.is_empty() {
            return;
        }
        let span = self.b.span(comment);
        let around = self.b.stand_in(scope);
        self.b.facts.scopes[scope].span.start = self.b.facts.scopes[scope].span.start.min(span.start);
        let block = self.b.enter(ScopeKind::Block, span);
        self.b.facts.scopes[block].is_discarded = true;
        let types = child(node, "type_parameters")
            .into_iter()
            .flat_map(parts)
            .filter_map(|p| child(p, "identifier"))
            .map(|n| self.b.spelled(n).1)
            .collect::<Vec<_>>();
        let mut of = Builder::unknown();
        for (word, first) in words {
            let range = word.start + comment.start_byte()..word.end + comment.start_byte();
            let name = self.b.name(spelling(&self.b.source[range.clone()]));
            let place = if first { Place::Bare } else { Place::Key(of) };
            let usage = if first && types.contains(&name) { Usage::Type } else { Usage::ElementName };
            let id = self.b.push_use(name, self.b.byte_span(&range), place, usage);
            of = self.b.term(Term::Name(id));
        }
        self.b.leave();
        self.b.stand_in(around);
    }
}
