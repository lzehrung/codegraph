//! A file is a struct. Its name in an expression is a type; an import never searches the
//! project for a same-named file, and a member never searches unrelated structs.

use super::*;
use crate::engine::answers::{Doubt, DoubtKind};
use crate::engine::facts::flags::zig as marks;
use crate::engine::facts::{of_name, Family, Part, ROOT_PATH};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::tables::{directory_of, join, Standing};

type Observations = HashedMap<ThingKey, (FileId, UseId)>;

// A type's name and its fields are two different contracts. Neither is another
// written reference. Keep one witness per contract, only for this generation.
pub(crate) fn observed(g: &Generation, file: FileId, decl: &Decl) -> Option<Doubt> {
    let path = if marks::field(decl.flags) {
        decl.container
    } else if decl.kind == DeclKind::Type {
        of_name(decl.path)
    } else {
        return None;
    };
    let names = g.observed.get_or_init(|| observations(g));
    let &(file, at) = names.get(&ThingKey::new(UnitId::file(file), file, path))?;
    Some(Doubt { kind: DoubtKind::Observed, file, at: Some(at) })
}

fn observations(g: &Generation) -> Observations {
    let mut names = Observations::default();
    let mut pending = Vec::new();
    for file in g.mentions().of([About::Derives(Family::Zig)]) {
        let Some(facts) = g.facts(file) else { continue };
        let r = Resolver::new(file, facts, g.reader());
        let mut unknown_tag = None;
        for &call in &facts.derived {
            let Term::Call { callee, args } = facts.terms[call] else { continue };
            let Term::Name(id) = facts.terms[callee] else { continue };
            let name = facts.text(facts.uses[id].name);
            let Some(&arg) = facts.list(args).get(usize::from(name == "valueAlloc")) else { continue };
            let ty = r.eval_value(r.own(arg));
            let site = (file, id);
            match (name, ty.thing()) {
                ("@typeName", Some((key, _))) => { names.entry(key.of_name()).or_insert(site); }
                ("@typeName", None) => {}
                ("@tagName" | "stringToEnum", Some((key, _))) => { names.entry(key).or_insert(site); }
                ("@tagName" | "stringToEnum", None) => unknown_tag = Some(site),
                _ => pending.push((file, ty, site)),
            }
        }
        if let Some(site) = unknown_tag {
            for (_, d) in facts.decls.iter().filter(|(_, d)| marks::field(d.flags) && d.flags.has(Flags::STATIC)) {
                names.entry(ThingKey::new(r.unit, file, d.container)).or_insert(site);
            }
        }
    }
    // A serializer follows nested values, including recursive records. Group the written
    // field types only in files reached from an observed type, once for each such file.
    let mut fields = HashedMap::default();
    let mut seen = HashSet::new();
    while let Some((file, value, site)) = pending.pop() {
        let inner = std::iter::successors(Some(&value), |ty| match ty {
            Ty::Pointer(inner) | Ty::Sequence(inner) | Ty::TypeName(inner) => Some(inner.as_ref()),
            Ty::Applied(_, args) => args.first(),
            _ => None,
        });
        let (key, file) = match inner.last() {
            Some(Ty::Module(Module::File(id))) => (ThingKey::new(UnitId::file(*id), *id, ROOT_PATH), *id),
            Some(ty) => {
                let Some((key, symbol)) = ty.thing() else { continue };
                (key, symbol.map_or(file, |s| s.file))
            }
            None => continue,
        };
        if !seen.insert(key) { continue; }
        names.entry(key).or_insert(site);
        let Some(facts) = g.facts(file) else { continue };
        let (reader, types) = fields.entry(file).or_insert_with(|| {
            let r = Resolver::new(file, facts, g.reader());
            let mut types = HashedMap::<_, Vec<_>>::default();
            for (_, field) in facts.decls.iter().filter(|(_, d)| marks::field(d.flags)) {
                let Typing::Written(term) = field.typing else { continue };
                types.entry(ThingKey::new(r.unit, file, field.container)).or_default().push(term);
            }
            (r, types)
        });
        for &term in types.get(&key).into_iter().flatten() {
            pending.push((file, reader.eval_value(reader.own(term)), site));
        }
    }
    names
}

impl<'g> Resolver<'g> {
    fn zig_file(&self, file: FileId, from: &str) -> ImportTarget {
        if !from.ends_with(".zig") {
            return ImportTarget::Outside;
        }
        let folder = directory_of(self.reader.path_of(file)).unwrap_or_default();
        let path = join(folder, from);
        match self.reader.standing(&path) {
            Some(Standing::File(target, Some(_))) => ImportTarget::File(target),
            Some(Standing::File(target, None) | Standing::Closed(target)) => {
                self.reached.borrow_mut().push(target);
                ImportTarget::File(target)
            }
            None => {
                self.sought.borrow_mut().push((path.into(), "".into(), 0));
                ImportTarget::Missing
            }
        }
    }

    pub(crate) fn zig_import(&self, from: &str) -> Lead<ImportTarget> {
        Lead::only(self.zig_file(self.file, from))
    }

    // A file publishes its own top-level `pub` declarations, not every name in its scope.
    pub(crate) fn zig_export(&self, id: ExportId) -> Resolution {
        match self.facts.exports[id].target {
            ExportTarget::Own(decl) => self.declared(decl),
            _ => Resolution::Unresolved(Reason::Unsupported),
        }
    }

    pub(crate) fn zig_loaded(&self, at: Written<'g>, import: ImportId) -> Ty<'g> {
        let from = at.import(import).0;
        match self.zig_file(at.file(), from) {
            ImportTarget::Outside if matches!(from, "std" | "builtin") => Ty::Outside(Origin::Unread),
            ImportTarget::File(file) => Ty::Module(Module::File(file)).type_name(),
            _ => Ty::Unknown,
        }
    }

    pub(crate) fn zig_element(&self, ty: &Ty<'g>, part: Part) -> Ty<'g> {
        let value = match ty {
            Ty::TypeName(of) => of.as_ref(),
            _ => ty,
        };
        match (value, part) {
            // The key of a leading-dot expression belongs to the expected type.
            // A value can be coerced to the success payload of !?T.
            (_, Part::Key) => {
                let mut owner = value;
                for _ in 0..2 {
                    let Ty::Applied(_, args) = owner else { break };
                    let Some(inner) = args.first() else { return Ty::Unknown };
                    owner = inner;
                }
                owner.clone().type_name()
            }
            (Ty::Applied(_, args), Part::Value) => args.first().cloned().unwrap_or(Ty::Unknown),
            (Ty::Sequence(of), Part::Each) => of.as_ref().clone(),
            (Ty::Pointer(to), Part::Each) => match to.as_ref() {
                Ty::Sequence(of) => of.as_ref().clone(),
                _ => Ty::Unknown,
            },
            _ => Ty::Unknown,
        }
    }

    pub(crate) fn zig_has(&self, ask: &Ask, of: &Ty) -> Said {
        let (ty, is_type) = match of {
            Ty::TypeName(ty) => (ty.as_ref(), true),
            Ty::Pointer(ty) => (ty.as_ref(), false),
            _ => (of, false),
        };
        let visible = |item: &Found| item.symbol.file == ask.file || item.flags.has(Flags::EXPORTED);
        let method = |item: &Found| matches!(ask.usage, Usage::Call(_)) && item.flags.has(Flags::METHOD);
        let mut candidates = match ty {
            // Slice and array lengths and slice pointers cannot name a container declaration.
            Ty::Sequence(_) if ask.name == Name::new("len") || ask.name == Name::new("ptr") => return Said::Given,
            Ty::Module(Module::File(file)) => {
                let Some(unit) = self.unit_of(*file) else { return Said::Unread(Reason::MissingModule) };
                if !is_type {
                    let key = ThingKey::new(unit, *file, ROOT_PATH);
                    let fields = self.reader.members(key, Meaning::VALUE, ask.name);
                    if !fields.found.is_empty() {
                        return self.said(&fields);
                    }
                }
                let mut names = self.reader.names(unit, Meaning::VALUE, ask.name);
                names.found.retain(|item| is_type || method(item));
                names
            }
            ty => {
                let Some((key, _)) = ty.thing() else { return Said::No };
                let mut found = self.reader.members(key, Meaning::VALUE, ask.name);
                found.found.retain(|item| item.flags.has(Flags::STATIC) == is_type || method(item));
                found
            }
        };
        candidates.found.retain(visible);
        self.said(&candidates)
    }
}
