package main

import (
	"path"
	"slices"
	"sort"
	"strings"

	"github.com/hashicorp/hcl/v2"
	"github.com/hashicorp/hcl/v2/hclsyntax"
	"github.com/hashicorp/terraform/internal/addrs"
	"github.com/hashicorp/terraform/internal/getmodules/moduleaddrs"
)

const (
	elsewhere  = "a module from elsewhere"
	undeclared = "nothing in the module has this name"
	formerName = "nothing has this name any more"
	byProvider = "the provider declares it"
	builtIn    = "Terraform declares it"
)

// The blocks with a type and a name, and what stands in front of them in a reference.
var typedBlocks = map[string]string{"resource": "", "data": "data.", "ephemeral": "ephemeral.", "action": "action."}

var moduleArguments = map[string]bool{"source": true, "version": true, "providers": true, "count": true, "for_each": true,
	"depends_on": true, "lifecycle": true}

// The arguments of nested blocks whose words are no references.
var keywords = map[string]bool{"variable.type": true, "lifecycle.ignore_changes": true, "provisioner.when": true,
	"provisioner.on_failure": true}

func (w *world) label(file int, block *hclsyntax.Block, i int) spot {
	at := block.LabelRanges[i].Start.Byte
	if w.texts[file][at] == '"' {
		at++
	}
	return spot{file, at}
}

func (w *world) attribute(file int, attr *hclsyntax.Attribute) spot { return spot{file, attr.NameRange.Start.Byte} }

// text is the value of a plain string and the spot of its first letter.
func (w *world) text(file int, expr hcl.Expression) (string, spot, bool) {
	template, ok := expr.(*hclsyntax.TemplateExpr)
	if !ok || !template.IsStringLiteral() {
		return "", spot{}, false
	}
	value, _ := template.Value(nil)
	return value.AsString(), spot{file, template.Parts[0].Range().Start.Byte}, true
}

// declare collects what a file declares at its top.
func (w *world) declare(mod *module, file int) {
	add := func(at spot, name, kind, key string, block *hclsyntax.Block) *decl {
		return w.add(mod, &decl{at: at, name: name, kind: kind, key: key, block: block})
	}
	for _, block := range w.bodies[file].Blocks {
		prefix, isTyped := typedBlocks[block.Type]
		switch {
		case isTyped && len(block.Labels) == 2:
			add(w.label(file, block, 1), block.Labels[1], block.Type, prefix+block.Labels[0]+"."+block.Labels[1], block)
		case block.Type == "locals":
			for name, attr := range block.Body.Attributes {
				add(w.attribute(file, attr), name, "local", "local."+name, block)
			}
		case block.Type == "terraform":
			for _, inner := range block.Body.Blocks {
				if inner.Type == "required_providers" {
					for name, attr := range inner.Body.Attributes {
						add(w.attribute(file, attr), name, "provider", "provider."+name, block).isFixed = true
						for _, each := range configurationAliases(file, attr.Expr) {
							add(each[1].at, each[1].name, "alias", "provider."+each[0].name+"."+each[1].name, nil)
						}
					}
				}
			}
		case len(block.Labels) != 1:
		case block.Type == "variable":
			add(w.label(file, block, 0), block.Labels[0], "variable", "var."+block.Labels[0], block)
		case block.Type == "output" || block.Type == "check":
			add(w.label(file, block, 0), block.Labels[0], block.Type, block.Type+"."+block.Labels[0], block)
		case block.Type == "module":
			add(w.label(file, block, 0), block.Labels[0], "module", "module."+block.Labels[0], block).source = w.source(mod, file, block)
		case block.Type == "provider":
			if attr := block.Body.Attributes["alias"]; attr != nil {
				if name, at, ok := w.text(file, attr.Expr); ok {
					add(at, name, "alias", "provider."+block.Labels[0]+"."+name, block)
				}
			}
		}
		if block.Type == "check" {
			for _, inner := range block.Body.Blocks {
				if inner.Type == "data" && len(inner.Labels) == 2 {
					add(w.label(file, inner, 1), inner.Labels[1], "data", "data."+inner.Labels[0]+"."+inner.Labels[1], inner)
				}
			}
		}
	}
}

func configurationAliases(file int, expr hcl.Expression) [][]step {
	object, _ := expr.(*hclsyntax.ObjectConsExpr)
	out := [][]step{}
	if object == nil {
		return out
	}
	for _, item := range object.Items {
		if list, ok := item.ValueExpr.(*hclsyntax.TupleConsExpr); ok && hcl.ExprAsKeyword(item.KeyExpr) == "configuration_aliases" {
			for _, each := range list.Exprs {
				if found := steps(file, each); len(found) == 2 {
					out = append(out, found)
				}
			}
		}
	}
	return out
}

// source is the folder of a module call.
func (w *world) source(mod *module, file int, block *hclsyntax.Block) string {
	attr := block.Body.Attributes["source"]
	if attr == nil {
		return "?"
	}
	value, _, ok := w.text(file, attr.Expr)
	if !ok {
		return "?"
	}
	if parsed, err := moduleaddrs.ParseModuleSource(value); err == nil {
		if local, ok := parsed.(addrs.ModuleSourceLocal); ok {
			return path.Join(mod.dir, string(local))
		}
	}
	return ""
}

// implyProviders lets the first configuration stand for a provider that nobody has required by name.
func (w *world) implyProviders(mod *module) {
	first := map[string]*decl{}
	for _, file := range w.moduleFiles(mod) {
		for _, block := range w.bodies[file].Blocks {
			if block.Type != "provider" || len(block.Labels) != 1 || mod.decls["provider."+block.Labels[0]] != nil {
				continue
			}
			known := first[block.Labels[0]]
			if known == nil || known.block.Body.Attributes["alias"] != nil && block.Body.Attributes["alias"] == nil {
				first[block.Labels[0]] = &decl{at: w.label(file, block, 0), name: block.Labels[0], kind: "provider",
					key: "provider." + block.Labels[0], block: block, isFixed: true}
			}
		}
	}
	for _, d := range first {
		w.add(mod, d)
	}
}

func (w *world) moduleFiles(mod *module) []int {
	files := []int{}
	for i, file := range w.files {
		if isConfig(file) && path.Dir(file) == mod.dir {
			files = append(files, i)
		}
	}
	return files
}

// compareDeclarations holds what this file has found against the module that Terraform has loaded.
func (w *world) compareDeclarations(mod *module) {
	c, theirs := mod.config, map[string]bool{}
	for prefix, names := range map[string][]string{"var.": keys(c.Variables), "local.": keys(c.Locals), "output.": keys(c.Outputs),
		"module.": keys(c.ModuleCalls), "check.": keys(c.Checks),
		"": slices.Concat(keys(c.ManagedResources), keys(c.DataResources), keys(c.EphemeralResources), keys(c.Actions))} {
		for _, name := range names {
			theirs[prefix+name] = true
			if mod.decls[prefix+name] == nil {
				w.out.Disagreements = append(w.out.Disagreements, []any{mod.dir, prefix + name, "only Terraform has it"})
			}
		}
	}
	for key, decls := range mod.decls {
		if !strings.HasPrefix(key, "provider.") && !theirs[key] {
			w.disagree(decls[0].at, key, "Terraform does not have it")
		}
	}
}

func keys[T any](m map[string]T) []string {
	out := []string{}
	for key := range m {
		out = append(out, key)
	}
	sort.Strings(out)
	return out
}

// step is one part of `a.b[0].c`; an index has no name.
type step struct {
	name string
	at   spot
}

// steps takes an address apart, also one with an index that Terraform has to compute.
func steps(file int, expr hcl.Expression) []step {
	switch e := expr.(type) {
	case *hclsyntax.ScopeTraversalExpr:
		return traversalSteps(file, e.Traversal)
	case *hclsyntax.IndexExpr:
		return append(steps(file, e.Collection), step{})
	case *hclsyntax.RelativeTraversalExpr:
		return append(steps(file, e.Source), traversalSteps(file, e.Traversal)...)
	case *hclsyntax.ParenthesesExpr:
		return steps(file, e.Expression)
	case *hclsyntax.TemplateExpr:
		// Old versions wrote addresses in quotes, and Terraform still reads them.
		if e.IsStringLiteral() {
			value, _ := e.Value(nil)
			start := e.Parts[0].Range().Start
			if t, diags := hclsyntax.ParseTraversalAbs([]byte(value.AsString()), "", start); !diags.HasErrors() {
				return traversalSteps(file, t)
			}
		}
	}
	return nil
}

func traversalSteps(file int, traversal hcl.Traversal) []step {
	out := []step{}
	for _, each := range traversal {
		switch s := each.(type) {
		case hcl.TraverseRoot:
			out = append(out, step{s.Name, spot{file, s.SrcRange.Start.Byte}})
		case hcl.TraverseAttr:
			out = append(out, step{s.Name, spot{file, s.SrcRange.End.Byte - len(s.Name)}})
		default:
			out = append(out, step{})
		}
	}
	return out
}

// readFile says what the names in a file mean.
func (w *world) readFile(file int) {
	r := &reader{world: w, mod: w.modules[path.Dir(w.files[file])], file: file}
	if isConfig(w.files[file]) {
		for _, block := range w.bodies[file].Blocks {
			r.block(block)
		}
		return
	}
	mod := w.variableModule(w.files[file])
	for name, attr := range w.bodies[file].Attributes {
		if at := w.attribute(file, attr); mod == nil {
			w.unknown(at, name, "assignment", "only the command line says which module this file is for")
		} else {
			w.use(at, name, "assignment", mod.decls["var."+name], undeclared)
		}
	}
}

// block reads a block at the top of a file, or a data source in a `check`.
func (r *reader) block(block *hclsyntax.Block) {
	w, inner := r.world, *r
	var call *decl
	switch _, isTyped := typedBlocks[block.Type]; {
	case block.Type == "terraform":
		r.aliasOwners(block)
		return
	case isTyped && len(block.Labels) == 2:
		w.outside(w.label(r.file, block, 0), block.Labels[0], "type", byProvider)
		inner.self = w.names[w.label(r.file, block, 1)]
	case block.Type == "module" && len(block.Labels) == 1:
		call = w.names[w.label(r.file, block, 0)]
	case block.Type == "provider" && len(block.Labels) == 1:
		if at := w.label(r.file, block, 0); w.names[at] == nil {
			r.provider([]step{{block.Labels[0], at}}, r.mod)
		}
	}
	if attr := block.Body.Attributes["for_each"]; attr != nil {
		inner.each = &decl{at: w.attribute(r.file, attr)}
	}
	if attr := block.Body.Attributes["count"]; attr != nil {
		inner.count = &decl{at: w.attribute(r.file, attr)}
	}
	for name, attr := range block.Body.Attributes {
		switch {
		case keywords[block.Type+"."+name]:
		case block.Type == "moved" || block.Type == "removed":
			inner.address(attr.Expr, formerName)
		case name == "provider":
			inner.provider(steps(r.file, attr.Expr), r.mod)
		case name == "depends_on":
			inner.oldList(attr.Expr)
		case block.Type == "import" && name == "to":
			inner.address(attr.Expr, undeclared)
		case call != nil && name == "providers":
			inner.passedProviders(attr.Expr, call)
		default:
			if call != nil && !moduleArguments[name] {
				inner.declaredIn(call, step{name, w.attribute(r.file, attr)}, "argument", "var.")
			}
			inner.expression(attr.Expr)
		}
	}
	inner.nested(block.Body)
}

// aliasOwners reads `aws` in `configuration_aliases = [aws.west]`.
func (r *reader) aliasOwners(block *hclsyntax.Block) {
	for _, inner := range block.Body.Blocks {
		for _, attr := range inner.Body.Attributes {
			if inner.Type == "required_providers" {
				for _, each := range configurationAliases(r.file, attr.Expr) {
					r.provider(each[:1], r.mod)
				}
			}
		}
	}
}

// oldList reads `depends_on`, whose items were strings in old versions.
func (r *reader) oldList(expr hcl.Expression) {
	list, _ := expr.(*hclsyntax.TupleConsExpr)
	if list == nil {
		return
	}
	for _, item := range list.Exprs {
		if _, isText := item.(*hclsyntax.TemplateExpr); isText {
			r.address(item, undeclared)
		} else {
			r.expression(item)
		}
	}
}

func (r *reader) passedProviders(expr hcl.Expression, call *decl) {
	object, _ := expr.(*hclsyntax.ObjectConsExpr)
	if object == nil {
		return
	}
	for _, item := range object.Items {
		r.provider(steps(r.file, item.ValueExpr), r.mod)
		if key, ok := item.KeyExpr.(*hclsyntax.ObjectConsKeyExpr); ok {
			r.provider(steps(r.file, key.Wrapped), r.world.modules[call.source])
		}
	}
}

// provider reads `aws` or `aws.west`.
func (r *reader) provider(found []step, mod *module) {
	key := "provider"
	for i, each := range found {
		key += "." + each.name
		role := []string{"provider", "alias"}[min(i, 1)]
		if mod == nil {
			r.world.outside(each.at, each.name, role, elsewhere)
		} else {
			r.world.use(each.at, each.name, role, mod.decls[key], "nobody configures it here")
		}
	}
}

// nested reads the blocks in a block, among them `dynamic`, whose label is a variable too.
func (r *reader) nested(body *hclsyntax.Body) {
	for _, block := range body.Blocks {
		inner := *r
		if block.Type == "data" && len(block.Labels) == 2 {
			inner.block(block)
			continue
		}
		if block.Type != "dynamic" || len(block.Labels) != 1 {
			for name, attr := range block.Body.Attributes {
				if !keywords[block.Type+"."+name] {
					inner.expression(attr.Expr)
				}
			}
			inner.nested(block.Body)
			continue
		}
		d := &decl{at: r.world.label(r.file, block, 0), name: block.Labels[0], kind: "dynamic", isFixed: true}
		for name, attr := range block.Body.Attributes {
			if found := steps(r.file, attr.Expr); name == "iterator" && len(found) == 1 {
				d = &decl{at: found[0].at, name: found[0].name, kind: "iterator"}
			} else {
				inner.expression(attr.Expr)
			}
		}
		r.world.add(nil, d)
		inner.scope = &scope{names: map[string]*decl{d.name: d}, outer: r.scope}
		for _, content := range block.Body.Blocks {
			for _, attr := range content.Body.Attributes {
				inner.expression(attr.Expr)
			}
			inner.nested(content.Body)
		}
	}
}

type scope struct {
	names map[string]*decl
	outer *scope
	isFor bool
}

// reader walks through expressions, with the names that only stand in a part of them.
type reader struct {
	world             *world
	mod               *module
	file              int
	each, count, self *decl
	scope             *scope
	loops             []map[string]*decl
	free              []spot
}

func (r *reader) find(name string) (*decl, bool) {
	for s := r.scope; s != nil; s = s.outer {
		if d := s.names[name]; d != nil {
			return d, s.isFor
		}
	}
	return nil, false
}

func (r *reader) expression(expr hcl.Expression) {
	r.free = nil
	hclsyntax.Walk(expr.(hclsyntax.Expression), r)
	// The parser has its own answer to which names a `for` declares.
	theirs := map[spot]bool{}
	for _, traversal := range expr.Variables() {
		theirs[spot{r.file, traversal[0].SourceRange().Start.Byte}] = true
	}
	for _, at := range r.free {
		if !theirs[at] {
			r.world.disagree(at, "a free name", "not for the parser")
		}
		delete(theirs, at)
	}
	for at := range theirs {
		r.world.disagree(at, "a name of `for`", "free for the parser")
	}
}

func (r *reader) Enter(node hclsyntax.Node) hcl.Diagnostics {
	switch n := node.(type) {
	case *hclsyntax.ForExpr:
		r.loops = append(r.loops, r.loop(n))
	case hclsyntax.ChildScope:
		r.scope = &scope{names: r.loops[len(r.loops)-1], outer: r.scope, isFor: true}
	case *hclsyntax.ScopeTraversalExpr:
		r.reference(n.Traversal)
	case *hclsyntax.RelativeTraversalExpr:
		r.computedOutput(n.Source, traversalSteps(r.file, n.Traversal))
	case *hclsyntax.SplatExpr:
		if each, ok := n.Each.(*hclsyntax.RelativeTraversalExpr); ok {
			r.computedOutput(n.Source, traversalSteps(r.file, each.Traversal))
		}
	case *hclsyntax.FunctionCallExpr:
		r.template(n)
	}
	return nil
}

func (r *reader) Exit(node hclsyntax.Node) hcl.Diagnostics {
	switch node.(type) {
	case *hclsyntax.ForExpr:
		r.loops = r.loops[:len(r.loops)-1]
	case hclsyntax.ChildScope:
		r.scope = r.scope.outer
	}
	return nil
}

// loop declares the names between `for` and `in`. The parser does not keep their places.
func (r *reader) loop(expr *hclsyntax.ForExpr) map[string]*decl {
	names := map[string]*decl{}
	tokens := r.world.tokens[r.file]
	i := sort.Search(len(tokens), func(i int) bool { return tokens[i].Range.Start.Byte >= expr.OpenRange.Start.Byte })
	for isBehind := false; i < len(tokens) && tokens[i].Range.Start.Byte < expr.CollExpr.Range().Start.Byte; i++ {
		word := string(tokens[i].Bytes)
		if tokens[i].Type != hclsyntax.TokenIdent {
			continue
		}
		if isBehind && (word == expr.KeyVar || word == expr.ValVar) {
			at := spot{r.file, tokens[i].Range.Start.Byte}
			names[word] = r.world.add(nil, &decl{at: at, name: word, kind: "for"})
		}
		isBehind = isBehind || word == "for"
	}
	return names
}

// reference reads `var.x`, `aws_vpc.main.id` and everything else that Terraform can refer to.
func (r *reader) reference(traversal hcl.Traversal) {
	w, found := r.world, traversalSteps(r.file, traversal)
	d, isFor := r.find(found[0].name)
	if !isFor {
		r.free = append(r.free, found[0].at)
	}
	if d != nil {
		w.use(found[0].at, d.name, "iterator", []*decl{d}, "")
		return
	}
	ref, diags := addrs.ParseRef(traversal)
	if ref == nil || diags.HasErrors() {
		w.unknown(found[0].at, found[0].name, "name", "Terraform cannot read it")
		return
	}
	implicit := func(target *decl) {
		if target == nil {
			w.unknown(found[0].at, found[0].name, found[0].name, "nothing around it gives it a meaning")
			return
		}
		w.use(found[0].at, found[0].name, found[0].name, []*decl{target}, "").RefusalOk = true
	}
	switch ref.Subject.(type) {
	case addrs.InputVariable:
		w.use(found[1].at, found[1].name, "variable", r.mod.decls["var."+found[1].name], undeclared)
	case addrs.LocalValue:
		w.use(found[1].at, found[1].name, "local", r.mod.decls["local."+found[1].name], undeclared)
	case addrs.ForEachAttr:
		implicit(r.each)
	case addrs.CountAttr:
		implicit(r.count)
	case addrs.SelfType:
		implicit(r.self)
	case addrs.Resource, addrs.ResourceInstance, addrs.Action, addrs.ActionInstance:
		r.typed(r.mod, found, undeclared)
	case addrs.ModuleCall, addrs.ModuleCallInstance, addrs.ModuleCallInstanceOutput:
		r.moduleOutput(found)
	default:
		w.outside(found[1].at, found[1].name, "built in", builtIn)
	}
}

// typed reads `aws_vpc.main.id` or `data.aws_ami.ubuntu.id`.
func (r *reader) typed(mod *module, found []step, reason string) {
	w, role, key := r.world, "resource", ""
	if len(found) < 2 {
		return
	}
	if prefix, ok := typedBlocks[found[0].name]; ok && len(found) > 2 {
		role, key, found = found[0].name, prefix, found[1:]
	}
	w.outside(found[0].at, found[0].name, "type", byProvider)
	if mod == nil {
		w.outside(found[1].at, found[1].name, role, elsewhere)
	} else {
		w.use(found[1].at, found[1].name, role, mod.decls[key+found[0].name+"."+found[1].name], reason)
	}
	for _, each := range found[2:] {
		if each.name != "" {
			w.outside(each.at, each.name, "attribute", byProvider)
			w.read(key+found[0].name, each.name)
			return
		}
	}
}

func (w *world) read(key, name string) {
	if w.reads[key] == nil {
		w.reads[key] = map[string]bool{}
	}
	w.reads[key][name] = true
}

// moduleOutput reads `module.network`, and the output behind it.
func (r *reader) moduleOutput(found []step) {
	calls := r.mod.decls["module."+found[1].name]
	r.world.use(found[1].at, found[1].name, "module", calls, undeclared)
	for _, each := range found[2:] {
		if each.name != "" {
			if len(calls) > 0 {
				r.declaredIn(calls[0], each, "output", "output.")
				r.world.read("module "+r.mod.dir+" "+calls[0].name, each.name)
			} else {
				r.world.outside(each.at, each.name, "output", undeclared)
			}
			return
		}
	}
}

// computedOutput reads `.id` in `module.network[var.i].id` and `module.network[*].id`.
func (r *reader) computedOutput(source hclsyntax.Expression, behind []step) {
	found := steps(r.file, source)
	if len(found) > 1 && found[0].name == "module" && len(behind) > 0 && behind[0].name != "" {
		for _, each := range found[2:] {
			if each.name != "" {
				return
			}
		}
		if d, _ := r.find("module"); d == nil {
			r.moduleOutput(append(found[:2:2], behind...))
		}
	}
}

// declaredIn looks for a name in the module that a call names.
func (r *reader) declaredIn(call *decl, each step, role, prefix string) {
	switch mod := r.world.modules[call.source]; {
	case call.source == "":
		r.world.outside(each.at, each.name, role, elsewhere)
	case mod == nil:
		r.world.unknown(each.at, each.name, role, "nobody knows the folder of the module")
	default:
		r.world.use(each.at, each.name, role, mod.decls[prefix+each.name], undeclared)
	}
}

// address reads `module.a.module.b.aws_vpc.main`, as in `moved` and `import`.
func (r *reader) address(expr hcl.Expression, reason string) {
	found, mod := steps(r.file, expr), r.mod
	for len(found) > 1 && found[0].name == "module" {
		var calls []*decl
		if mod != nil {
			calls = mod.decls["module."+found[1].name]
			r.world.use(found[1].at, found[1].name, "module", calls, reason)
		} else {
			r.world.outside(found[1].at, found[1].name, "module", elsewhere)
		}
		if mod = nil; len(calls) > 0 {
			mod = r.world.modules[calls[0].source]
		} else {
			reason = formerName
		}
		for found = found[2:]; len(found) > 0 && found[0].name == ""; found = found[1:] {
		}
	}
	r.typed(mod, found, reason)
	hclsyntax.VisitAll(expr.(hclsyntax.Node), func(node hclsyntax.Node) hcl.Diagnostics {
		if index, ok := node.(*hclsyntax.IndexExpr); ok {
			r.expression(index.Key)
		}
		return nil
	})
}

// template reads `templatefile("x.tftpl", { name = ... })`: the keys are the names in that file.
func (r *reader) template(call *hclsyntax.FunctionCallExpr) {
	if call.Name != "templatefile" || len(call.Args) != 2 {
		return
	}
	object, _ := call.Args[1].(*hclsyntax.ObjectConsExpr)
	file, isKnown := r.world.templatePath(r.mod, call.Args[0])
	if object == nil || !isKnown {
		return
	}
	text := r.world.texts[file]
	expr, diags := hclsyntax.ParseTemplate(text, r.world.files[file], hcl.InitialPos)
	if diags.HasErrors() {
		return
	}
	for _, item := range object.Items {
		name := hcl.ExprAsKeyword(item.KeyExpr)
		if name == "" {
			continue
		}
		at := spot{r.file, item.KeyExpr.Range().Start.Byte}
		d := r.world.add(nil, &decl{at: at, name: name, kind: "template"})
		for _, traversal := range expr.Variables() {
			if traversal.RootName() != name {
				continue
			}
			use := spot{file, traversal[0].SourceRange().Start.Byte}
			if known := r.world.sites[use]; known != nil {
				known.Targets = append(known.Targets, r.world.place(d.at))
			} else {
				r.world.use(use, name, "template", []*decl{d}, "")
			}
		}
	}
}

func (w *world) templatePath(mod *module, expr hcl.Expression) (int, bool) {
	template, ok := expr.(*hclsyntax.TemplateExpr)
	if !ok {
		return 0, false
	}
	file := ""
	for _, part := range template.Parts {
		if literal, ok := part.(*hclsyntax.LiteralValueExpr); ok {
			file += literal.Val.AsString()
		} else if found := steps(0, part); len(found) == 2 && found[0].name == "path" && found[1].name == "module" {
			file += mod.dir
		} else {
			return 0, false
		}
	}
	i, ok := w.index[path.Clean(file)]
	return i, ok
}
