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
	notHere    = "nobody configures it here"
	notSet     = "the module has no such variable, and Terraform ignores it"
	byProvider = "the provider declares it"
	builtIn    = "Terraform declares it"
	noFolder   = "nobody knows the folder of the module"
	noModule   = "only the command line says which module this file is for"
	noMeaning  = "nothing around it gives it a meaning"
	unreadable = "Terraform cannot read it"
)

// Terraform refuses a module with one of these. Something else adds to it, or it is broken.
var undecided = map[string]bool{undeclared: true, noFolder: true, noModule: true, noMeaning: true, unreadable: true}

// The blocks with a type and a name, and what stands in front of them in a reference.
var typedBlocks = map[string]string{"resource": "", "data": "data.", "ephemeral": "ephemeral.", "action": "action."}

var moduleArguments = map[string]bool{"source": true, "version": true, "providers": true, "count": true, "for_each": true,
	"depends_on": true, "lifecycle": true}

// The arguments of nested blocks whose words are no references.
var keywords = map[string]bool{"variable.type": true, "lifecycle.ignore_changes": true, "provisioner.when": true,
	"provisioner.on_failure": true}

// label is the spot of a label without its quote.
func (w *world) label(file int, block *hclsyntax.Block, i int) step {
	at := block.LabelRanges[i].Start.Byte
	if w.texts[file][at] == '"' {
		at++
	}
	return step{block.Labels[i], spot{file, at}}
}

func attribute(file int, attr *hclsyntax.Attribute) step {
	return step{attr.Name, spot{file, attr.NameRange.Start.Byte}}
}

// text is the value of a plain string and the spot of its first letter.
func text(file int, attr *hclsyntax.Attribute) (step, bool) {
	if attr == nil {
		return step{}, false
	}
	template, ok := attr.Expr.(*hclsyntax.TemplateExpr)
	if !ok || !template.IsStringLiteral() {
		return step{}, false
	}
	value, _ := template.Value(nil)
	return step{value.AsString(), spot{file, template.Parts[0].Range().Start.Byte}}, true
}

// blockKey is what the references to a block begin with, or nothing.
func blockKey(block *hclsyntax.Block) string {
	name := strings.Join(block.Labels, ".")
	switch prefix, isTyped := typedBlocks[block.Type]; {
	case isTyped && len(block.Labels) == 2:
		return prefix + name
	case len(block.Labels) == 1 && block.Type == "variable":
		return "var." + name
	case len(block.Labels) == 1 && slices.Contains([]string{"output", "check", "module"}, block.Type):
		return block.Type + "." + name
	}
	return ""
}

// declare collects what a file declares at its top.
func (w *world) declare(mod *module, file int) {
	add := func(s step, kind, key string, block *hclsyntax.Block) *decl {
		return w.add(mod, &decl{step: s, kind: kind, key: key, block: block})
	}
	for _, top := range w.bodies[file].Blocks {
		blocks := hclsyntax.Blocks{top}
		if top.Type == "check" {
			blocks = append(blocks, top.Body.Blocks...)
		}
		for _, block := range blocks {
			if key := blockKey(block); key != "" {
				d := add(w.label(file, block, len(block.Labels)-1), block.Type, key, block)
				if block.Type == "module" {
					d.source = source(mod, file, block)
				}
			}
		}
		switch top.Type {
		case "locals":
			for name, attr := range top.Body.Attributes {
				add(attribute(file, attr), "local", "local."+name, top)
			}
		case "provider":
			if alias, ok := text(file, top.Body.Attributes["alias"]); ok {
				add(alias, "alias", "provider."+top.Labels[0]+"."+alias.name, top)
			}
		}
		for _, attr := range requiredProviders(top) {
			add(attribute(file, attr), "provider", "provider."+attr.Name, top).isFixed = true
			for _, each := range configurationAliases(file, attr.Expr) {
				add(each[1], "alias", "provider."+each[0].name+"."+each[1].name, top)
			}
		}
	}
}

func requiredProviders(block *hclsyntax.Block) hclsyntax.Attributes {
	for _, inner := range block.Body.Blocks {
		if block.Type == "terraform" && inner.Type == "required_providers" {
			return inner.Body.Attributes
		}
	}
	return nil
}

// configurationAliases reads `configuration_aliases = [aws.west]`.
func configurationAliases(file int, expr hcl.Expression) [][]step {
	out := [][]step{}
	pairs, _ := hcl.ExprMap(expr)
	for _, pair := range pairs {
		if hcl.ExprAsKeyword(pair.Key) != "configuration_aliases" {
			continue
		}
		list, _ := hcl.ExprList(pair.Value)
		for _, each := range list {
			if found := steps(file, each); len(found) == 2 {
				out = append(out, found)
			}
		}
	}
	return out
}

// source is the folder of a module call.
func source(mod *module, file int, block *hclsyntax.Block) string {
	value, ok := text(file, block.Body.Attributes["source"])
	if !ok {
		return "?"
	}
	if parsed, err := moduleaddrs.ParseModuleSource(value.name); err == nil {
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
				first[block.Labels[0]] = &decl{step: w.label(file, block, 0), kind: "provider", key: "provider." + block.Labels[0],
					block: block, isFixed: true}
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
	case *hclsyntax.ObjectConsKeyExpr:
		return steps(file, e.Wrapped)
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
	mod, reason := w.variableModule(w.files[file]), notSet
	if mod == nil {
		reason = noModule
	}
	for name, attr := range w.bodies[file].Attributes {
		w.use(attribute(file, attr), "assignment", mod.find("var."+name), reason)
	}
}

// block reads a block at the top of a file, or a data source in a `check`.
func (r *reader) block(block *hclsyntax.Block) {
	w, inner := r.world, *r
	var call *decl
	switch _, isTyped := typedBlocks[block.Type]; {
	case block.Type == "terraform":
		for _, attr := range requiredProviders(block) {
			for _, each := range configurationAliases(r.file, attr.Expr) {
				r.provider(each[:1], r.mod)
			}
		}
		return
	case isTyped && len(block.Labels) == 2:
		w.use(w.label(r.file, block, 0), "type", nil, byProvider)
		inner.self = w.names[w.label(r.file, block, 1).at]
	case block.Type == "module" && len(block.Labels) == 1:
		call = w.names[w.label(r.file, block, 0).at]
	case block.Type == "provider" && len(block.Labels) == 1:
		if name := w.label(r.file, block, 0); w.names[name.at] == nil {
			r.provider([]step{name}, r.mod)
		}
	}
	if attr := block.Body.Attributes["for_each"]; attr != nil {
		inner.each = &decl{step: attribute(r.file, attr)}
	}
	if attr := block.Body.Attributes["count"]; attr != nil {
		inner.count = &decl{step: attribute(r.file, attr)}
	}
	for name, attr := range block.Body.Attributes {
		switch {
		case keywords[block.Type+"."+name]:
		case block.Type == "moved" || block.Type == "removed":
			inner.address(attr.Expr, formerName)
		case name == "provider":
			inner.provider(steps(r.file, attr.Expr), r.mod)
		case name == "depends_on":
			// Its items were strings in old versions.
			list, _ := hcl.ExprList(attr.Expr)
			for _, item := range list {
				if _, isText := item.(*hclsyntax.TemplateExpr); isText {
					inner.address(item, undeclared)
				} else {
					inner.expression(item)
				}
			}
		case block.Type == "import" && name == "to":
			inner.address(attr.Expr, undeclared)
		case call != nil && name == "providers":
			pairs, _ := hcl.ExprMap(attr.Expr)
			for _, pair := range pairs {
				inner.provider(steps(r.file, pair.Key), w.modules[call.source])
				inner.provider(steps(r.file, pair.Value), r.mod)
			}
		default:
			if call != nil && !moduleArguments[name] {
				inner.declaredIn(call, attribute(r.file, attr), "argument", "var.")
			}
			inner.expression(attr.Expr)
		}
	}
	inner.nested(block.Body)
}

// provider reads `aws` or `aws.west`.
func (r *reader) provider(found []step, mod *module) {
	// A module can use what its caller configures, but not an alias of it that it does not name.
	key, reasons := "provider", []string{notHere, undeclared}
	if mod == nil {
		reasons = []string{elsewhere, elsewhere}
	}
	for i, each := range found[:min(len(found), 2)] {
		key += "." + each.name
		r.world.use(each, []string{"provider", "alias"}[i], mod.find(key), reasons[i])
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
		d := &decl{step: r.world.label(r.file, block, 0), kind: "dynamic", isFixed: true}
		for name, attr := range block.Body.Attributes {
			if found := steps(r.file, attr.Expr); name == "iterator" && len(found) == 1 {
				d = &decl{step: found[0], kind: "iterator"}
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
			names[word] = r.world.add(nil, &decl{step: step{word, spot{r.file, tokens[i].Range.Start.Byte}}, kind: "for"})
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
		w.use(found[0], "iterator", []*decl{d}, "")
		return
	}
	ref, diags := addrs.ParseRef(traversal)
	if ref == nil || diags.HasErrors() {
		w.use(found[0], "name", nil, unreadable)
		return
	}
	implicit := func(target *decl) {
		targets := []*decl{target}
		if target == nil {
			targets = nil
		}
		w.use(found[0], found[0].name, targets, noMeaning).RefusalOk = true
	}
	switch ref.Subject.(type) {
	case addrs.InputVariable:
		w.use(found[1], "variable", r.mod.find("var."+found[1].name), undeclared)
	case addrs.LocalValue:
		w.use(found[1], "local", r.mod.find("local."+found[1].name), undeclared)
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
		w.use(found[1], "built in", nil, builtIn)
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
	if mod == nil {
		reason = elsewhere
	}
	w.use(found[0], "type", nil, byProvider)
	w.use(found[1], role, mod.find(key+found[0].name+"."+found[1].name), reason)
	if each := named(found[2:]); each != nil {
		w.use(*each, "attribute", nil, byProvider)
		w.read(key+found[0].name, each.name)
	}
}

// named is the first step that is no index.
func named(found []step) *step {
	if i := slices.IndexFunc(found, func(each step) bool { return each.name != "" }); i >= 0 {
		return &found[i]
	}
	return nil
}

func (w *world) read(key, name string) {
	if w.reads[key] == nil {
		w.reads[key] = map[string]bool{}
	}
	w.reads[key][name] = true
}

// moduleOutput reads `module.network`, and the output behind it.
func (r *reader) moduleOutput(found []step) {
	calls := r.mod.find("module." + found[1].name)
	r.world.use(found[1], "module", calls, undeclared)
	switch each := named(found[2:]); {
	case each == nil:
	case len(calls) == 0:
		r.world.use(*each, "output", nil, undeclared)
	default:
		r.declaredIn(calls[0], *each, "output", "output.")
		r.world.read("module "+r.mod.dir+" "+calls[0].name, each.name)
	}
}

// computedOutput reads `.id` in `module.network[var.i].id` and `module.network[*].id`.
func (r *reader) computedOutput(source hclsyntax.Expression, behind []step) {
	found := steps(r.file, source)
	if len(found) < 2 || found[0].name != "module" || behind[0].name == "" || named(found[2:]) != nil {
		return
	}
	if d, _ := r.find("module"); d == nil {
		r.moduleOutput(append(found[:2:2], behind...))
	}
}

// declaredIn looks for a name in the module that a call names.
func (r *reader) declaredIn(call *decl, each step, role, prefix string) {
	mod, reason := r.world.modules[call.source], undeclared
	if call.source == "" {
		reason = elsewhere
	} else if mod == nil {
		reason = noFolder
	}
	r.world.use(each, role, mod.find(prefix+each.name), reason)
}

// address reads `module.a.module.b.aws_vpc.main`, as in `moved` and `import`.
func (r *reader) address(expr hcl.Expression, reason string) {
	found, mod := steps(r.file, expr), r.mod
	for len(found) > 1 && found[0].name == "module" {
		calls := mod.find("module." + found[1].name)
		if mod == nil {
			reason = elsewhere
		}
		r.world.use(found[1], "module", calls, reason)
		if mod = nil; len(calls) > 0 {
			mod = r.world.modules[calls[0].source]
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
	given, _ := hcl.ExprMap(call.Args[1])
	file, isKnown := r.world.templatePath(r.mod, call.Args[0])
	if !isKnown {
		return
	}
	text := r.world.texts[file]
	expr, diags := hclsyntax.ParseTemplate(text, r.world.files[file], hcl.InitialPos)
	if diags.HasErrors() {
		return
	}
	for _, pair := range given {
		name := hcl.ExprAsKeyword(pair.Key)
		if name == "" {
			continue
		}
		d := r.world.add(nil, &decl{step: step{name, spot{r.file, pair.Key.Range().Start.Byte}}, kind: "template"})
		for _, traversal := range expr.Variables() {
			if traversal.RootName() != name {
				continue
			}
			use := spot{file, traversal[0].SourceRange().Start.Byte}
			if known := r.world.sites[use]; known != nil {
				known.Targets = append(known.Targets, r.world.place(d.at))
			} else {
				r.world.use(step{name, use}, "template", []*decl{d}, "")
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
