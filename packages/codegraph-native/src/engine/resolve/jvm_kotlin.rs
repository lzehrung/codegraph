//! Kotlin's file scope: one explicit binding, the package, then star and default
//! imports. Each step asks only for the spelling in question, even for a star.
use super::jvm::{MANY,MISSING,OPEN};
use super::*;
use crate::engine::facts::{jvm::package_path,path_of,ROOT_PATH,Unnamed};

/// Conventional Gradle layout. A custom hierarchy cannot be recovered from a
/// build script without running it. In particular, two actuals are not rivals
/// in the common source set, nor is one an alternative for the other.
fn source_set(path:&str) -> Option<(&str,&str)> {
    let (root, path) = path.rsplit_once("/src/").or_else(||path.strip_prefix("src/").map(|p|("",p)))?;
    let set = path.split_once('/')?.0;
    Some((root,set))
}

fn here(from:&str, other:&str, expect:bool) -> Option<bool> {
    let (root,set) = source_set(from)?;
    let (module,side) = source_set(other)?;
    if root!=module { return None; }
    if side==set {return Some(true);}
    fn platform(set:&str) -> Option<&str> {set.strip_suffix("Main").or_else(||set.strip_suffix("Test"))}
    let main = platform(set)?;
    if set.ends_with("Test") && side.ends_with("Main") && platform(side)==Some(main) {return Some(true);}
    // The standalone JVM view compiles the intermediate source sets as common
    // dependencies. A common source never sees the JVM implementation.
    let jvm = matches!(main,"jvm"|"android"|"jvmAndroid");
    if expect {return Some(!jvm && side.ends_with("Main"));}
    if matches!(main,"common"|"nonJs"|"systemFileSystem"|"zlib") || jvm { return Some(false); }
    None
}

fn owner(path:&str) -> TypePath {
    package_path(path.rsplit_once('.').map_or("",|p|p.0))
}

impl<'g> Resolver<'g> {
    fn kt_key(&self, path:TypePath) -> ThingKey {
        ThingKey::new(self.unit,self.file,path)
    }

    fn kt_named(&self,key:ThingKey,name:Name,usage:Usage,from:FileId) -> Resolution {
        let typed = usage==Usage::Type;
        let all = matches!(usage,Usage::Either|Usage::ElementName);
        let mut hits = self.reader.members(key,if typed {Meaning::TYPE} else {Meaning::VALUE},name);
        if !typed && (hits.found.is_empty() || all) {
            let types = self.reader.members(key,Meaning::TYPE,name);
            hits.is_open |= types.is_open;
            for ty in types.found {
                if !hits.found.iter().any(|value|value.symbol==ty.symbol) { hits.found.push(ty); }
            }
        }
        if hits.is_open {return OPEN;}
        if hits.found.is_empty() {return MISSING;}
        let mut unsure = false;
        let mut conditional = false;
        hits.found.retain(|hit| {
            let file = hit.symbol.file;
            if hit.flags.has(Flags::PRIVATE) && file!=from { return false; }
            if !hit.flags.has(Flags::CONDITIONAL) { return true; }
            conditional = true;
            if file==from {return true;}
            let visible = here(self.reader.path_of(from),self.reader.path_of(file),hit.flags.has(Flags::SIGNATURE));
            unsure |= visible.is_none();
            visible==Some(true)
        });
        if unsure || hits.found.is_empty() && conditional {return OPEN;}
        if !all {
            hits.found.retain(|hit| !hit.flags.has(Flags::EXTENSION));
            if let Usage::Call(Some(n)) = usage {
                hits.found.retain(|hit| {
                    if hit.kind!=DeclKind::Function {return true;}
                    let Some(item) = self.item_of(hit.symbol) else {return false;};
                    item.signature.is_some_and(|sig|item.place.signature(sig).takes(n))
                });
            } else if matches!(usage,Usage::Read|Usage::Write) {
                hits.found.retain(|hit|hit.kind!=DeclKind::Function);
            }
        }
        match hits.found.as_slice() {
            [] => MISSING,
            [one] => self.found(one),
            several if all && several.iter().all(|hit|hit.kind==DeclKind::Function) => {
                self.several(several.iter().map(|hit|Target::Declaration(hit.symbol)),None).unwrap_or(OPEN)
            }
            _ => MANY,
        }
    }

    pub(crate) fn kotlin_imported(&self,at:Written<'g>,id:ImportId,usage:Usage) -> Resolution {
        let (path,kind,_) = at.import(id);
        let ImportKind::Named(name) = kind else {return OPEN};
        let found = self.kt_named(self.kt_key(owner(path)),name,usage,at.file());
        if found==MISSING {OPEN} else {found}
    }
    pub(crate) fn kotlin_import(&self,id:Option<ImportId>,from:&str) -> Lead<ImportTarget> {
        let missing = Lead::only(ImportTarget::Missing);
        let Some(id) = id else {return missing};
        if self.facts.imports[id].kind == ImportKind::Star {
            let mut files = self.reader.in_package(self.unit,Name::new(from)).map(ImportTarget::File);
            if let Some(target) = files.next() {
                let others:Vec<_> = files.collect();
                return Lead {target,others:(!others.is_empty()).then(||others.into())};
            }
            return self.jvm_import(Some(id),from);
        }
        let found = self.kotlin_imported(self.own(TermId::new(0)),id,Usage::Either);
        if let Some(symbol) = self.first_target(found) { return Lead::only(ImportTarget::File(symbol.file)); }
        missing
    }
    pub(crate) fn kotlin_member(&self,of:&Ty<'g>,name:Name,usage:Usage,from:FileId) -> Resolution {
        let Some((key,symbol)) = of.clone().value().unapplied().thing() else {return OPEN};
        let own = self.kt_named(key,name,usage,from);
        if symbol.is_some() || own!=MISSING {return own;}
        let mut found = MISSING;
        for import in self.reader.imports(from).filter(|imp|imp.kind==ImportKind::Star) {
            let candidate = self.kt_named(self.kt_key(package_path(&import.from)),name,usage,from);
            if candidate==MISSING {continue;}
            if found!=MISSING && found!=candidate {return MANY;}
            found = candidate;
        }
        if found!=MISSING {return found;}
        for path in defaults() {
            let candidate = self.kt_named(self.kt_key(*path),name,usage,from);
            if candidate==MISSING {continue;}
            if found!=MISSING && found!=candidate {return MANY;}
            found = candidate;
        }
        found
    }

    /// A documentation link or written type can name a nested declaration. An
    /// unresolved root is a possible package prefix, but a bound name ends it.
    pub(crate) fn kotlin_key(&self,id:UseId,name:Name,mut of:TermId) -> Resolution {
        let usage = self.facts.uses[id].usage;
        let mut path = Vec::new();
        let key = loop {
            match self.facts.terms[of] {
                Term::Space(space) => break self.kt_key(space),
                Term::Applied {base,..} => of = base,
                Term::Name(prefix) => {
                    let found = self.resolve(prefix);
                    if !found.is_missing() {
                        let Some(item) = self.item_behind(found) else {return OPEN};
                        if !is_type(item.kind) {return OPEN;}
                        break self.kt_key(path.into_iter().rev().fold(item.path,path_of));
                    }
                    path.push(self.name_of(prefix));
                    match self.facts.uses[prefix].place {
                        Place::Key(parent) => of = parent,
                        Place::Bare => break self.kt_key(path.into_iter().rev().fold(ROOT_PATH,path_of)),
                        _ => return OPEN,
                    }
                }
                _ => return OPEN,
            }
        };
        self.kt_named(key,name,usage,self.file)
    }

    pub(crate) fn kotlin_pick(&self,id:UseId,found:Resolution) -> Resolution {
        let each = &self.facts.uses[id];
        if each.place!=Place::Bare { return found; }
        let text = self.facts.text(each.name);
        if text=="this" {
            for (_,scope) in self.facts.scopes_from(each.scope) {
                if scope.kind==ScopeKind::Type { return scope.decl.map_or(OPEN,|id|self.declared(id)); }
                if scope.kind==ScopeKind::Function && (scope.unnamed==Unnamed::Lambda || scope.decl.is_some_and(|id|self.facts.decls[id].flags.has(Flags::EXTENSION))) {return OPEN;}
            }
            return OPEN;
        }
        if text=="it" && !matches!(found,Resolution::Local(_)) {return OPEN;}
        found
    }
}

fn defaults() -> &'static [TypePath] {
    static DEFAULTS: std::sync::LazyLock<[TypePath;10]> = std::sync::LazyLock::new(||[
        "kotlin","kotlin.annotation","kotlin.collections","kotlin.comparisons","kotlin.io","kotlin.ranges",
        "kotlin.sequences","kotlin.text","java.lang","kotlin.jvm",
    ].map(package_path));
    DEFAULTS.as_slice()
}
