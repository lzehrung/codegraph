//! Refinements belong to a local binding and a control path, never to its spelling.
//! A delayed function cannot assume that a test in its caller is still in force.
use super::*;
use std::collections::HashSet;

#[derive(Default)]
pub(super) struct Flow {
    pub(super) mutable: HashSet<DeclId>,
    pub(super) guards: Vec<(ScopeId, DeclId, TermId)>,
    pub(super) test: Option<Test>,
}

#[derive(Clone, Copy)]
pub(super) struct Test {
    decl: DeclId,
    value: TermId,
    positive: bool,
}

fn leaves(node:Node)->bool {
    let tail = if node.kind()=="block" {parts(node).last().unwrap_or(node)} else {node};
    matches!(tail.kind(),"return_expression"|"throw_expression") && field(tail,"label").is_none()
}

impl Kotlin<'_, '_> {
    /// A plain assignment, increment or captured write invalidates an inferred var
    /// throughout the function. A written type, unlike an initializer, remains valid.
    pub(super) fn finish_writes(&mut self) {
        if self.flow.mutable.is_empty() {return;}
        for index in 0..self.b.facts.uses.len() {
            let each=&self.b.facts.uses.as_slice()[index];
            if each.usage!=Usage::Write || each.place!=Place::Bare {continue;}
            if let Some(id)=self.b.meant(each.scope,each.name).0 {
                if self.flow.mutable.remove(&id) && matches!(self.b.facts.decls[id].typing, Typing::Value(_)) {
                    self.b.facts.decls[id].typing=Typing::Unknown;
                }
            }
        }
    }
    pub(super) fn local(&self,term:TermId)->Option<DeclId> {
        let Term::Name(id)=self.b.facts.terms[term] else {return None;};
        let each=&self.b.facts.uses[id];
        if each.place!=Place::Bare {return None;}
        self.b.meant(each.scope,each.name).0
    }
    pub(super) fn refined(&self,term:TermId)->Option<TermId> {
        if self.flow.guards.is_empty(){return None;}
        let id=self.local(term)?;
        let function=self.b.function_scope();
        self.flow.guards.iter().rev().find_map(|&(scope,decl,value)| (function==scope && decl==id).then_some(value))
    }
    fn assume(&mut self,test:Option<Test>,positive:bool) {
        if let Some(test)=test.filter(|test|test.positive==positive && !self.flow.mutable.contains(&test.decl)) {
            self.flow.guards.push((self.b.function_scope(),test.decl,test.value));
        }
    }
    pub(super) fn test(&mut self,node:Node,subject:Option<DeclId>)->TermId {
        let mut decl=subject;
        let mut ty=None;
        for part in parts(node) {
            let term=self.node(part);
            if is_type(part){ ty=Some(term); } else {decl=self.local(term);}
        }
        self.flow.test=decl.zip(ty).map(|(decl,ty)|Test{decl,value:self.b.term(Term::Cast(ty)),positive:!has(node,"!is")});
        self.builtin("Boolean")
    }
    pub(super) fn statement(&mut self,node:Node)->TermId {
        let result=self.node(node);
        if node.kind()=="call_expression" {
            let head=first_part(node).filter(|p|p.kind()=="identifier");
            let contract=head.is_some_and(|p|matches!(self.b.text(p),"require"|"check") && self.b.declaring_scope(self.b.text(p)).is_none());
            let arg=child(node,"value_arguments").and_then(first_part).and_then(first_part);
            if contract && arg.is_some_and(|a|matches!(a.kind(),"is_expression"|"binary_expression")) { self.assume(self.flow.test,true); }
        }
        result
    }
    pub(super) fn conditional(&mut self,node:Node)->TermId {
        let mut items=parts(node);
        let Some(condition)=items.next() else {return Builder::unknown()};
        self.node(condition);
        let test=self.flow.test.filter(|_|matches!(condition.kind(),"is_expression"|"binary_expression"));
        let start=self.flow.guards.len();
        let mut values=Vec::new();
        let mut survives=None;
        for (index,branch) in items.enumerate(){
            let positive=index==0;
            self.assume(test,positive);
            let value=self.node(branch);
            if leaves(branch) {survives=Some(!positive);} else {values.push(value);}
            self.flow.guards.truncate(start);
        }
        if let Some(side)=survives {self.assume(test,side);}
        self.options(&values)
    }
    pub(super) fn entry_result(&mut self,node:Node,subject:Option<DeclId>)->TermId {
        let start=self.flow.guards.len();
        let mut value=Builder::unknown();
        for part in parts(node) {
            if part.kind()=="type_test" && !has(node,",") {
                self.test(part,subject);
                self.assume(self.flow.test,true);
            } else { value=self.node(part); }
        }
        self.flow.guards.truncate(start);
        value
    }
    pub(super) fn binary(&mut self,node:Node)->TermId {
        let mut items=parts(node);
        let Some(left)=items.next() else {return Builder::unknown()};
        let start=self.flow.guards.len();
        let a=self.node(left);
        if matches!(left.kind(),"is_expression"|"binary_expression") && (has(node,"&&")||has(node,"||")) {self.assume(self.flow.test,has(node,"&&"));}
        let right_is_null=parts(node).nth(1).is_some_and(|n|self.b.text(n)=="null");
        let b=items.map(|part|self.node(part)).last().unwrap_or_else(Builder::unknown);
        self.flow.guards.truncate(start);
        self.flow.test = if right_is_null && (has(node,"!=")||has(node,"==")) {
            self.local(a).map(|decl| Test {decl,positive:has(node,"!="),value:self.b.term(Term::Dereference(a))})
        } else {None};
        if has(node,"?:") {self.options(&[a,b])}
        else if ["==","!=","===","!==","&&","||","<",">","<=",">="].iter().any(|token|has(node,token)){self.builtin("Boolean")}
        else {Builder::unknown()}
    }
}
