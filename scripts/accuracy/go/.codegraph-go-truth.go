package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"go/types"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// All positions use physical source and 1-based UTF-16 columns, not //line directives
// or go/token's byte columns. The leading integer indexes the document's files.
type position [3]int

type site struct {
	At        position  `json:"p"`
	Name      string    `json:"n"`
	Role      string    `json:"r"`
	Target    *position `json:"t,omitempty"`
	Reason    string    `json:"x,omitempty"`
	Selection *selector `json:"s,omitempty"`
}

type selector struct {
	Kind     string      `json:"kind"`
	Index    []int       `json:"index"`
	Embedded []*position `json:"embedded"`
	Indirect bool        `json:"indirect"`
}

type implementation struct {
	Concrete  position      `json:"concrete"`
	Interface position      `json:"interface"`
	Mode      string        `json:"mode"`
	Methods   [][2]position `json:"methods"`
}

type problem struct {
	Files []int  `json:"files"`
	Stage string `json:"stage"`
}

type view struct {
	Files      []int            `json:"files"`
	Sites      []site           `json:"sites"`
	Imports    []position       `json:"imports"`
	Switches   [][2]position    `json:"switches"`
	Implements []implementation `json:"implements"`
	Problems   []problem        `json:"problems"`
}

type census struct {
	Version    int      `json:"version"`
	Go         string   `json:"go"`
	Platform   string   `json:"platform"`
	Tags       []string `json:"tags"`
	Files      []string `json:"files"`
	Production view     `json:"production"`
	Tests      *view    `json:"tests"`
}

// go list supplies file selection, import IDs and the separate test package variants.
// No -export or -compiled: even dependencies are read and type-checked from source.
type listed struct {
	Dir, ImportPath, Name, ForTest string
	GoFiles, InvalidGoFiles        []string
	Imports                        []string
	DepOnly                        bool
	ImportMap                      map[string]string
	Module                         *struct{ GoVersion string }
	Error                          *struct{ Err string }
	local                          bool
	started                        bool
	stage                          string
	pkg                            *types.Package
	info                           *types.Info
	syntax                         []*ast.File
}

type sourceFile struct {
	index int
	data  []byte
}

type loader struct {
	root  string
	fset  *token.FileSet
	pkgs  map[string]*listed
	files map[string]sourceFile
}

func (l *loader) relative(filename string) (string, bool) {
	name, err := filepath.Rel(l.root, filename)
	return filepath.ToSlash(name), err == nil && name != ".." && !strings.HasPrefix(name, "../")
}

func (l *loader) position(pos token.Pos) *position {
	if !pos.IsValid() {
		return nil
	}
	at := l.fset.PositionFor(pos, false)
	file, ok := l.files[at.Filename]
	if !ok {
		return nil
	}
	column := 1
	for text := file.data[at.Offset-at.Column+1 : at.Offset]; len(text) > 0; {
		r, size := utf8.DecodeRune(text)
		column++
		if r > 0xffff {
			column++
		}
		text = text[size:]
	}
	return &position{file.index, at.Line, column}
}

type sourceImporter struct {
	loader *loader
	from   *listed
}

func (i sourceImporter) Import(path string) (*types.Package, error) {
	if path == "unsafe" {
		return types.Unsafe, nil
	}
	id := i.from.ImportMap[path]
	if id == "" {
		id = path
	}
	dep := i.loader.pkgs[id]
	if dep == nil {
		return nil, fmt.Errorf("no go list entry for %s", id)
	}
	if pkg := i.loader.check(dep); pkg != nil {
		return pkg, nil
	}
	return nil, fmt.Errorf("could not type-check import %s", path)
}

func (l *loader) check(p *listed) *types.Package {
	if p.started {
		return p.pkg
	}
	p.started = true
	if p.Error != nil {
		p.stage = "list"
		return nil
	}
	files := p.syntax
	if files == nil {
		for _, name := range p.GoFiles {
			filename := filepath.Join(p.Dir, name)
			var source interface{}
			if file, ok := l.files[filename]; ok {
				source = file.data
			}
			f, err := parser.ParseFile(l.fset, filename, source, parser.SkipObjectResolution|parser.ParseComments)
			if err != nil {
				p.stage = "parse"
				return nil
			}
			files = append(files, f)
		}
	}
	if p.local {
		p.info = &types.Info{
			Defs: map[*ast.Ident]types.Object{}, Uses: map[*ast.Ident]types.Object{},
			Implicits: map[ast.Node]types.Object{}, Selections: map[*ast.SelectorExpr]*types.Selection{},
			Types: map[ast.Expr]types.TypeAndValue{}, Instances: map[*ast.Ident]types.Instance{},
			Scopes: map[ast.Node]*types.Scope{},
		}
	}
	cfg := types.Config{
		Importer: sourceImporter{l, p}, IgnoreFuncBodies: !p.local,
		Sizes: types.SizesFor("gc", runtime.GOARCH),
	}
	if p.Module != nil && p.Module.GoVersion != "" {
		cfg.GoVersion = "go" + p.Module.GoVersion
	}
	pkg, err := cfg.Check(strings.SplitN(p.ImportPath, " [", 2)[0], l.fset, files, p.info)
	if err != nil {
		p.stage = "type"
		if p.local {
			fmt.Fprintln(os.Stderr, err)
		}
		return nil
	}
	p.pkg = pkg
	if p.local {
		p.syntax = files
	}
	return pkg
}

func (l *loader) answer(obj types.Object) (*position, string) {
	if obj == nil {
		return nil, "nonbinding"
	}
	if at := l.position(obj.Pos()); at != nil {
		return at, ""
	}
	_, builtin := obj.(*types.Builtin)
	if obj.Pkg() == nil || builtin {
		return nil, "builtin"
	}
	if field, ok := obj.(*types.Var); ok && field.IsField() {
		return nil, "external-field"
	}
	return nil, "external-package"
}

func (l *loader) selectPath(sel *types.Selection) *selector {
	index := sel.Index()
	result := &selector{
		[...]string{"field", "method-value", "method-expression"}[sel.Kind()],
		index, make([]*position, len(index)-1), sel.Indirect(),
	}
	receive := sel.Recv()
	for step, fieldIndex := range index[:len(index)-1] {
		if ptr, ok := types.Unalias(receive).(*types.Pointer); ok {
			receive = ptr.Elem()
		}
		field := receive.Underlying().(*types.Struct).Field(fieldIndex)
		result.Embedded[step] = l.position(field.Pos())
		receive = field.Type()
	}
	return result
}

// Map AST roles independently of the type checker's Uses map. In particular,
// an embedded type identifier is also a field declaration at the same token.
func (l *loader) collectFile(p *listed, f *ast.File, out *view) error {
	roles := map[*ast.Ident]string{f.Name: "package-clause"}
	selections := map[*ast.Ident]*selector{}
	ast.Inspect(f, func(n ast.Node) bool {
		switch n := n.(type) {
		case *ast.SelectorExpr:
			if sel := p.info.Selections[n]; sel != nil {
				roles[n.Sel] = "selector"
				selections[n.Sel] = l.selectPath(sel)
			} else {
				roles[n.Sel] = "qualified"
			}
		case *ast.CompositeLit:
			if _, ok := p.info.TypeOf(n).Underlying().(*types.Struct); ok {
				for _, elt := range n.Elts {
					if kv, ok := elt.(*ast.KeyValueExpr); ok {
						if id, ok := kv.Key.(*ast.Ident); ok {
							roles[id] = "key"
						}
					}
				}
			}
		case *ast.TypeSwitchStmt:
			if assign, ok := n.Assign.(*ast.AssignStmt); ok {
				if id, ok := assign.Lhs[0].(*ast.Ident); ok {
					roles[id] = "switch"
				}
			}
		case *ast.CaseClause:
			if obj := p.info.Implicits[n]; obj != nil {
				out.Switches = append(out.Switches, [2]position{*l.position(n.Pos()), *l.position(obj.Pos())})
			}
		case *ast.ImportSpec:
			if obj := p.info.Implicits[n]; obj != nil {
				out.Imports = append(out.Imports, *l.position(obj.Pos()))
			}
		}
		return true
	})
	var unclassified *ast.Ident
	ast.Inspect(f, func(n ast.Node) bool {
		id, ok := n.(*ast.Ident)
		if !ok {
			return true
		}
		s := site{At: *l.position(id.Pos()), Name: id.Name, Role: roles[id], Selection: selections[id]}
		def, use := p.info.Defs[id], p.info.Uses[id]
		switch {
		case id.Name == "_":
			s.Role, s.Reason = "blank", "blank"
		case id.Name == ".":
			s.Role, s.Reason = "dot-import", "nonbinding"
		case s.Role == "package-clause":
			s.Reason = "package-clause"
		case s.Role == "switch":
			s.Target = &s.At
		case def != nil && use != nil:
			s.Role = "embedded"
			s.Target, s.Reason = l.answer(use)
		case def != nil:
			s.Role, s.Target = "def", &s.At
			if _, label := def.(*types.Label); label {
				s.Role = "label-def"
			}
		case use != nil:
			if s.Role == "" {
				s.Role = "use"
				if _, label := use.(*types.Label); label {
					s.Role = "label-use"
				}
			}
			s.Target, s.Reason = l.answer(use)
		default:
			unclassified = id
		}
		out.Sites = append(out.Sites, s)
		return true
	})
	if unclassified != nil {
		return fmt.Errorf("unclassified identifier %q at %s", unclassified.Name, l.fset.Position(unclassified.Pos()))
	}
	return nil
}

// Link corresponding method declarations, not just types: a rename changing the
// spelling of one side alone can destroy a structural implementation.
func (l *loader) relations(pkgs []*listed) []implementation {
	type named struct {
		at    position
		typ   types.Type
		iface *types.Interface
	}
	var concretes, interfaces []named
	seen := map[types.Type]bool{}
	add := func(typ types.Type) {
		typ = types.Unalias(typ)
		if seen[typ] {
			return
		}
		if n, ok := typ.(*types.Named); ok {
			if n.TypeParams().Len() != 0 && n.TypeArgs().Len() == 0 {
				return
			}
			if at := l.position(n.Obj().Pos()); at != nil {
				seen[typ] = true
				if iface, ok := n.Underlying().(*types.Interface); ok {
					interfaces = append(interfaces, named{*at, typ, iface.Complete()})
				} else {
					concretes = append(concretes, named{*at, typ, nil})
				}
			}
		}
	}
	for _, p := range pkgs {
		for _, def := range p.info.Defs {
			if def, ok := def.(*types.TypeName); ok && !def.IsAlias() {
				add(def.Type())
			}
		}
		for _, instance := range p.info.Instances {
			add(instance.Type)
		}
	}
	result := []implementation{}
	for _, c := range concretes {
		ptr := types.NewPointer(c.typ)
		for _, i := range interfaces {
			value, pointer := types.Implements(c.typ, i.iface), types.Implements(ptr, i.iface)
			if !value && !pointer {
				continue
			}
			mode, recv := "pointer", types.Type(ptr)
			if value {
				mode, recv = "value", c.typ
				if pointer {
					mode = "both"
				}
			}
			row := implementation{c.at, i.at, mode, [][2]position{}}
			for index := range i.iface.NumMethods() {
				method := i.iface.Method(index)
				impl, _, _ := types.LookupFieldOrMethod(recv, false, method.Pkg(), method.Name())
				from, to := l.position(impl.Pos()), l.position(method.Pos())
				if from != nil && to != nil {
					row.Methods = append(row.Methods, [2]position{*from, *to})
				}
			}
			result = append(result, row)
		}
	}
	// Multiple instantiated types may project to the same declaration pair. Keep
	// exactly the distinct proven modes/methods, independent of map iteration.
	slices.SortFunc(result, func(a, b implementation) int {
		if c := comparePosition(a.Concrete, b.Concrete); c != 0 {
			return c
		}
		if c := comparePosition(a.Interface, b.Interface); c != 0 {
			return c
		}
		if c := strings.Compare(a.Mode, b.Mode); c != 0 {
			return c
		}
		return slices.CompareFunc(a.Methods, b.Methods, comparePair)
	})
	return slices.CompactFunc(result, func(a, b implementation) bool {
		return a.Concrete == b.Concrete && a.Interface == b.Interface && a.Mode == b.Mode && slices.Equal(a.Methods, b.Methods)
	})
}

func comparePosition(a, b position) int { return slices.Compare(a[:], b[:]) }

func comparePair(a, b [2]position) int {
	if c := comparePosition(a[0], b[0]); c != 0 {
		return c
	}
	return comparePosition(a[1], b[1])
}

func (l *loader) collect(pkgs []*listed) (view, error) {
	out := view{[]int{}, []site{}, []position{}, [][2]position{}, []implementation{}, []problem{}}
	var checked []*listed
	seen := map[int]bool{}
	for _, pkg := range pkgs {
		if l.check(pkg) == nil {
			files := []int{}
			for _, name := range append(slices.Clone(pkg.GoFiles), pkg.InvalidGoFiles...) {
				if file, ok := l.files[filepath.Join(pkg.Dir, name)]; ok {
					files = append(files, file.index)
				}
			}
			slices.Sort(files)
			out.Problems = append(out.Problems, problem{slices.Compact(files), pkg.stage})
			continue
		}
		checked = append(checked, pkg)
		for _, f := range pkg.syntax {
			index := (*l.position(f.Pos()))[0]
			if seen[index] {
				return out, fmt.Errorf("duplicate file in one configuration: %s", l.fset.Position(f.Pos()).Filename)
			}
			seen[index] = true
			out.Files = append(out.Files, index)
			if err := l.collectFile(pkg, f, &out); err != nil {
				return out, err
			}
		}
	}
	slices.Sort(out.Files)
	slices.SortFunc(out.Sites, func(a, b site) int { return comparePosition(a.At, b.At) })
	slices.SortFunc(out.Imports, comparePosition)
	slices.SortFunc(out.Switches, comparePair)
	out.Implements = l.relations(checked)
	return out, nil
}

type edit struct {
	Start, End    position
	Before, After string
}

type rename struct {
	At         position
	Name, Next string
	Edits      []edit
}

type review struct {
	Dir         string
	Tags, Files []string
	Tests       bool
	Requests    []position
	Jobs        [][]rename
	Candidates  []map[string]string `json:"candidates,omitempty"`
	Results     [][]effect          `json:"results,omitempty"`
}

type effect struct {
	Verdict string `json:"verdict"`
	Why     string `json:"why,omitempty"`
	Message string `json:"message,omitempty"`
}

type identifier struct {
	node *ast.Ident
	pkg  *listed
}

// Source anchors are stable even across generic instantiations. The external
// packages are immutable and shared across checks, so their positions are too.
func binding(obj types.Object) token.Pos {
	if obj == nil {
		return token.NoPos
	}
	return obj.Pos()
}

// Struct fields and methods share a namespace but have no lexical
// Object.Parent. Index it once, including anonymous structs and interfaces.
func memberPeers(p *listed, peers map[types.Object][]types.Object) {
	collect := func(t types.Type) {
		var members []types.Object
		if named, ok := t.(*types.Named); ok {
			for i := range named.NumMethods() {
				members = append(members, named.Method(i))
			}
		}
		switch body := t.Underlying().(type) {
		case *types.Struct:
			for i := range body.NumFields() {
				members = append(members, body.Field(i))
			}
		case *types.Interface:
			for i := range body.NumExplicitMethods() {
				members = append(members, body.ExplicitMethod(i))
			}
		}
		for _, member := range members {
			if len(members) > len(peers[member]) {
				peers[member] = members
			}
		}
	}
	for _, obj := range p.info.Defs {
		if name, ok := obj.(*types.TypeName); ok && !name.IsAlias() {
			collect(name.Type())
		}
	}
	for expr, typed := range p.info.Types {
		switch expr.(type) {
		case *ast.StructType, *ast.InterfaceType:
			collect(typed.Type)
		}
	}
}

// Pick names from the compiler's scopes, never from an engine answer. Dot
// imports have the same capture risk as star imports in other languages.
func (l *loader) candidates(at position, id identifier, ids map[position]identifier, peers map[types.Object][]types.Object) map[string]string {
	names := map[string]string{}
	if id.node == nil {
		return names
	}
	p, name := id.pkg, id.node.Name
	object := p.info.Defs[id.node]
	var owner *types.Scope
	if object != nil {
		owner = object.Parent()
	}
	choose := func(kind, candidate string) {
		if candidate != name && candidate != "_" && token.IsIdentifier(candidate) && (names[kind] == "" || candidate < names[kind]) {
			names[kind] = candidate
		}
	}
	if owner != nil {
		for _, candidate := range owner.Names() {
			choose("same", candidate)
		}
	}
	for _, peer := range peers[object] {
		choose("same", peer.Name())
	}
	for pos, other := range ids {
		def := other.pkg.info.Defs[other.node]
		if def != nil && pos[0] != at[0] && def.Parent() == other.pkg.pkg.Scope() {
			choose("sibling", other.node.Name)
		}
		use := other.pkg.info.Uses[other.node]
		if use == nil {
			continue
		}
		scope := other.pkg.pkg.Scope().Innermost(other.node.Pos())
		if scope == nil {
			continue
		}
		if owner != nil && scope == owner && use.Parent() != owner && use.Pkg() != nil {
			choose("capture", other.node.Name)
		}
		if use != object {
			continue
		}
		for ; scope != nil && scope != owner && scope != types.Universe; scope = scope.Parent() {
			for _, candidate := range scope.Names() {
				_, lookup := scope.LookupParent(candidate, other.node.Pos())
				if lookup == nil {
					continue
				}
				choose("between", candidate)
				if lookup.Pkg() != nil && lookup.Pkg() != other.pkg.pkg {
					choose("star", candidate)
				}
			}
		}
	}
	return names
}

func (l *loader) judge(r *review, packages []*listed) {
	ids := map[position]identifier{}
	var active []*listed
	for _, p := range packages {
		if l.check(p) == nil {
			continue
		}
		active = append(active, p)
		for _, f := range p.syntax {
			ast.Inspect(f, func(n ast.Node) bool {
				if id, ok := n.(*ast.Ident); ok {
					ids[*l.position(id.Pos())] = identifier{id, p}
				}
				return true
			})
		}
	}
	if r.Jobs == nil {
		peers := map[types.Object][]types.Object{}
		for _, p := range active {
			memberPeers(p, peers)
		}
		for _, at := range r.Requests {
			r.Candidates = append(r.Candidates, l.candidates(at, ids[at], ids, peers))
		}
		return
	}
	// Production and test variants can contain the same physical file. Apply
	// its edits to both syntax trees when a dependency uses the other view.
	nodes := map[position][]*ast.Ident{}
	for _, p := range l.pkgs {
		for _, f := range p.syntax {
			ast.Inspect(f, func(n ast.Node) bool {
				if id, ok := n.(*ast.Ident); ok {
					pos := *l.position(id.Pos())
					nodes[pos] = append(nodes[pos], id)
				}
				return true
			})
		}
	}
	for _, group := range r.Jobs {
		r.Results = append(r.Results, l.isolate(active, ids, nodes, group))
	}
}

// Identifier replacements preserve AST shape and original token.Pos. Refuse
// anything else instead of checking a substitute or losing a damaged token.
func (l *loader) apply(active []*listed, ids map[position]identifier, nodes map[position][]*ast.Ident, group []rename) effect {
	changed := map[*ast.Ident]string{}
	defer func() {
		for id, name := range changed {
			id.Name = name
		}
	}()
	watch := map[string]bool{}
	for _, request := range group {
		watch[request.Name], watch[request.Next] = true, true
		if !token.IsIdentifier(request.Next) || request.Next == "_" {
			return effect{"falseSafe", "syntax", request.Next}
		}
		decl := ids[request.At]
		if decl.node == nil {
			return effect{"unknown", "not in checked view", ""}
		}
		if decl.pkg.Name == "main" && decl.node.Name == "main" && decl.pkg.info.Defs[decl.node] == decl.pkg.pkg.Scope().Lookup("main") {
			return effect{"falseSafe", "entry point", "main.main"}
		}
		for _, edit := range request.Edits {
			end := edit.Start
			end[2] += len(utf16.Encode([]rune(edit.Before)))
			if edit.End != end || edit.After != request.Next || ids[edit.Start].node == nil {
				return effect{"falseSafe", "invalid edit", edit.Before}
			}
			for _, node := range nodes[edit.Start] {
				if node.Name != edit.Before {
					return effect{"falseSafe", "wrong source", edit.Before}
				}
				changed[node] = node.Name
				node.Name = edit.After
			}
		}
		if decl.node.Name != request.Next {
			return effect{"falseSafe", "declaration not renamed", request.Name}
		}
	}
	after := *l
	after.pkgs = make(map[string]*listed, len(l.pkgs))
	for name, p := range l.pkgs {
		if p.local {
			fresh := *p
			fresh.started, fresh.pkg, fresh.info = false, nil, nil
			after.pkgs[name] = &fresh
		} else {
			after.pkgs[name] = p
		}
	}
	for _, p := range active {
		if after.check(after.pkgs[p.ImportPath]) == nil {
			return effect{"falseSafe", "type", p.ImportPath}
		}
	}
	var first *position
	for at, id := range ids {
		if !watch[id.node.Name] && !watch[changed[id.node]] {
			continue
		}
		before, now := id.pkg.info, after.pkgs[id.pkg.ImportPath].info
		if binding(before.Uses[id.node]) != binding(now.Uses[id.node]) || binding(before.Defs[id.node]) != binding(now.Defs[id.node]) {
			if first == nil || comparePosition(at, *first) < 0 {
				first = &at
			}
		}
	}
	if first != nil {
		return effect{"falseSafe", "rebound", fmt.Sprint(*first)}
	}
	return effect{Verdict: "equivalent"}
}

func (l *loader) isolate(active []*listed, ids map[position]identifier, nodes map[position][]*ast.Ident, group []rename) []effect {
	result := l.apply(active, ids, nodes, group)
	if len(group) > 1 && result.Verdict != "equivalent" {
		mid := len(group) / 2
		return append(l.isolate(active, ids, nodes, group[:mid]), l.isolate(active, ids, nodes, group[mid:])...)
	}
	out := make([]effect, len(group))
	for i := range out {
		out[i] = result
	}
	return out
}

func run(root string, tags []string, request *review) (census, error) {
	out := census{Version: 1, Go: runtime.Version(), Platform: runtime.GOOS + "/" + runtime.GOARCH, Tags: tags, Files: []string{}}
	cmd := exec.Command("go", "list", "-e", "-deps", "-test", "-json", "-tags="+strings.Join(tags, ","), "./...")
	cmd.Dir = root
	cmd.Stderr = os.Stderr
	data, err := cmd.Output()
	if err != nil {
		return out, err
	}
	l := loader{root, token.NewFileSet(), map[string]*listed{}, map[string]sourceFile{}}
	dec := json.NewDecoder(bytes.NewReader(data))
	paths := map[string]bool{}
	var regular, withTests []*listed
	overrides := map[string]bool{}
	for {
		var p listed
		if err := dec.Decode(&p); err != nil {
			if err == io.EOF {
				break
			}
			return out, err
		}
		l.pkgs[p.ImportPath] = &p
		_, p.local = l.relative(p.Dir)
		if !p.local || p.ForTest == "" && p.Name == "main" && strings.HasSuffix(p.ImportPath, ".test") {
			p.local = false
			continue
		}
		for _, name := range append(slices.Clone(p.GoFiles), p.InvalidGoFiles...) {
			if path, ok := l.relative(filepath.Join(p.Dir, name)); ok {
				paths[path] = true
			}
		}
		if p.ForTest == "" {
			regular = append(regular, &p)
		} else if slices.ContainsFunc(p.GoFiles, func(file string) bool { return strings.HasSuffix(file, "_test.go") }) {
			withTests = append(withTests, &p)
			if strings.HasPrefix(p.ImportPath, p.ForTest+" [") {
				overrides[p.ForTest] = true
			}
		}
	}
	for name := range paths {
		out.Files = append(out.Files, name)
	}
	slices.Sort(out.Files)
	for i, name := range out.Files {
		filename := filepath.Join(root, name)
		data, err := os.ReadFile(filename)
		if err != nil {
			return out, err
		}
		l.files[filename] = sourceFile{i, data}
	}
	// go list -test also reports dependencies that only the test program imports,
	// such as a package in testdata/. Do not move them into the production view.
	var production []*listed
	visited := map[string]bool{}
	var visit func(p *listed)
	visit = func(p *listed) {
		if p == nil || visited[p.ImportPath] {
			return
		}
		visited[p.ImportPath] = true
		if p.local {
			production = append(production, p)
		}
		for _, id := range p.Imports {
			visit(l.pkgs[id])
		}
	}
	for _, p := range regular {
		if !p.DepOnly {
			visit(p)
		}
	}
	sortPackages := func(pkgs []*listed) {
		slices.SortFunc(pkgs, func(a, b *listed) int { return strings.Compare(a.ImportPath, b.ImportPath) })
	}
	sortPackages(production)
	if request != nil {
		if !slices.Equal(request.Files, out.Files) {
			return out, fmt.Errorf("file table changed for %s", request.Dir)
		}
		if !request.Tests {
			l.judge(request, production)
			return out, nil
		}
	}
	out.Production, err = l.collect(production)
	if err != nil {
		return out, err
	}
	if len(withTests) > 0 {
		for _, p := range regular {
			if !overrides[p.ImportPath] {
				withTests = append(withTests, p)
			}
		}
		sortPackages(withTests)
		if request != nil {
			l.judge(request, withTests)
			return out, nil
		}
		tests, err := l.collect(withTests)
		if err != nil {
			return out, err
		}
		out.Tests = &tests
	}
	return out, nil
}

func checks(root string) error {
	input, err := os.ReadFile(filepath.Join(root, ".codegraph-renames.json"))
	if err != nil {
		return err
	}
	var reviews []review
	if err := json.Unmarshal(input, &reviews); err != nil {
		return err
	}
	results := make([]map[string]interface{}, 0, len(reviews))
	for i := range reviews {
		r := &reviews[i]
		if !filepath.IsLocal(r.Dir) {
			return fmt.Errorf("invalid input directory")
		}
		if _, err := run(filepath.Join(root, r.Dir), r.Tags, r); err != nil {
			return err
		}
		if r.Jobs == nil {
			results = append(results, map[string]interface{}{"candidates": append([]map[string]string{}, r.Candidates...)})
		} else {
			results = append(results, map[string]interface{}{"results": append([][]effect{}, r.Results...)})
		}
	}
	return json.NewEncoder(os.Stdout).Encode(results)
}

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "expected one comma-separated tag list")
		os.Exit(1)
	}
	tags := []string{}
	if os.Args[1] != "" {
		tags = strings.Split(os.Args[1], ",")
	}
	root, err := os.Getwd()
	if err == nil && os.Args[1] == "codegraph_rename_checks" {
		err = checks(root)
	} else if err == nil {
		var output census
		output, err = run(root, tags, nil)
		if err == nil {
			err = json.NewEncoder(os.Stdout).Encode(output)
		}
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
