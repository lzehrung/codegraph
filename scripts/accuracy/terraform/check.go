package main

import (
	"fmt"
	"path"
	"slices"
	"strings"

	goversion "github.com/hashicorp/go-version"
	"github.com/hashicorp/hcl/v2"
	"github.com/hashicorp/hcl/v2/hclsyntax"
	"github.com/hashicorp/terraform/internal/addrs"
	"github.com/hashicorp/terraform/internal/configs"
	"github.com/hashicorp/terraform/internal/configs/configschema"
	"github.com/hashicorp/terraform/internal/providers"
	mocks "github.com/hashicorp/terraform/internal/providers/testing"
	"github.com/hashicorp/terraform/internal/provisioners"
	"github.com/hashicorp/terraform/internal/terraform"
	"github.com/hashicorp/terraform/internal/tfdiags"
	"github.com/zclconf/go-cty/cty"
)

const standIn = "stand_in"

// validate is `terraform validate` for every module that no other module calls. The stand-ins for the providers accept
// what the project writes and reads.
func (w *world) validate() {
	called := map[string]bool{}
	for _, mod := range w.modules {
		for key, decls := range mod.decls {
			if strings.HasPrefix(key, "module.") {
				called[decls[0].source] = true
			}
		}
	}
	schemas := w.schemas()
	provider := func() (providers.Interface, error) { return &mocks.MockProvider{GetProviderSchemaResponse: schemas}, nil }
	provisioner := func() (provisioners.Interface, error) {
		return &terraform.MockProvisioner{GetSchemaResponse: provisioners.GetSchemaResponse{Provisioner: schemas.Provider.Body}}, nil
	}
	checked := map[string]bool{}
	for _, dir := range keys(w.modules) {
		if called[dir] {
			continue
		}
		// A rename changes few modules, and the others were checked before.
		key := w.textBelow(dir, map[string]bool{})
		if known, ok := checkedRoots[key]; ok {
			w.diags = append(w.diags, known...)
			continue
		}
		before := len(w.diags)
		keep := func() { checkedRoots[key] = slices.Clone(w.diags[before:]) }
		config, diags := terraform.BuildConfigWithGraph(w.modules[dir].config, configs.ModuleWalkerFunc(w.load), nil, nil)
		w.reportAll(diags)
		if diags.HasErrors() {
			keep()
			continue
		}
		factories := map[addrs.Provider]providers.Factory{}
		for _, each := range config.ProviderTypes() {
			factories[each] = provider
		}
		context, diags := terraform.NewContext(&terraform.ContextOpts{Meta: &terraform.ContextMeta{Env: "default"}, Providers: factories, Provisioners: map[string]provisioners.Factory{
			"local-exec": provisioner, "remote-exec": provisioner, "file": provisioner}})
		if !diags.HasErrors() {
			diags = context.Validate(config, nil)
		}
		w.reportAll(diags)
		keep()
		if !diags.HasErrors() {
			config.DeepEach(func(c *configs.Config) { checked[c.Module.SourceDir] = true })
		}
	}
	w.compareReferences(checked)
}

var checkedRoots = map[string][]problem{}

// textBelow is the text of a module and of all that it calls.
func (w *world) textBelow(dir string, seen map[string]bool) string {
	mod := w.modules[dir]
	if mod == nil || seen[dir] {
		return ""
	}
	seen[dir] = true
	text := dir
	for _, file := range w.moduleFiles(mod) {
		text += "\n" + w.files[file] + "\n" + string(w.texts[file])
	}
	for _, key := range keys(mod.decls) {
		text += w.textBelow(mod.decls[key][0].source, seen)
	}
	return text
}

func (w *world) reportAll(diags tfdiags.Diagnostics) {
	for _, d := range diags {
		if d.Severity() == tfdiags.Error {
			var at *hcl.Range
			if d.Source().Subject != nil {
				at = d.Source().Subject.ToHCL().Ptr()
			}
			w.diags = append(w.diags, newProblem(d.Description().Summary, d.Description().Detail, at))
		}
	}
}

// compareReferences holds the answers against the references that the running Terraform cannot follow.
func (w *world) compareReferences(checked map[string]bool) {
	missing := map[spot]bool{}
	for _, p := range w.diags {
		isImport := strings.HasPrefix(p.summary, "Configuration for import target does not exist")
		if isImport || strings.HasPrefix(p.summary, "Reference to undeclared") || p.summary == "Unsupported argument" {
			for at, s := range w.sites {
				if w.files[at.file] == p.file && at.byte >= p.start && at.byte < p.end && (!isImport || s.Role != "module") {
					missing[at] = true
				}
			}
		}
	}
	compared := []string{"variable", "local", "resource", "data", "module", "argument"}
	for at, s := range w.sites {
		isKnown := len(s.Targets) > 0
		switch {
		case !slices.Contains(compared, s.Role) || s.Unknown && s.Reason != undeclared || w.unused(at) || s.Reason == elsewhere || s.Reason == formerName:
		case isKnown && missing[at]:
			w.disagree(at, s.Name, "Terraform says that nothing has this name")
		case !isKnown && !missing[at] && checked[path.Dir(w.files[at.file])] && !strings.HasSuffix(w.files[at.file], ".tfvars"):
			w.disagree(at, s.Name, "Terraform finds something")
		}
	}
}

// unused is a place in the configuration of a provider. Terraform does not look at it if no resource needs it.
func (w *world) unused(at spot) bool {
	return slices.ContainsFunc(w.bodies[at.file].Blocks, func(block *hclsyntax.Block) bool {
		return block.Type == "provider" && block.Range().Start.Byte <= at.byte && at.byte < block.Body.Range().End.Byte
	})
}

// load gives Terraform a module of the project, or one that takes and returns what its caller wants.
func (w *world) load(req *configs.ModuleRequest) (*configs.Module, *goversion.Version, hcl.Diagnostics) {
	dir := req.Parent.Module.SourceDir
	if local, ok := req.SourceAddr.(addrs.ModuleSourceLocal); ok {
		if mod := w.modules[path.Join(dir, string(local))]; mod != nil {
			return mod.config, nil, nil
		}
	}
	made := path.Join(".elsewhere", dir, req.Name)
	text := fmt.Sprintf("data %q \"any\" {}\n", standIn)
	for key := range w.reads["module "+dir+" "+req.Name] {
		text += fmt.Sprintf("output %q {\n value = data.%s.any.result\n}\n", key, standIn)
	}
	for _, d := range w.modules[dir].decls["module."+req.Name] {
		for name, attr := range d.block.Body.Attributes {
			if name == "providers" {
				text += w.requirements(req.Parent.Module, d.at.file, attr.Expr)
			} else if !moduleArguments[name] {
				text += fmt.Sprintf("variable %q {}\n", name)
			}
		}
	}
	write(made+"/main.tf", text)
	mod, diags := w.parser.LoadConfigDir(made)
	return mod, nil, diags
}

func (w *world) requirements(parent *configs.Module, file int, expr hcl.Expression) string {
	pairs, _ := hcl.ExprMap(expr)
	sources, aliases := map[string]string{}, map[string][]string{}
	for _, pair := range pairs {
		key, value := steps(file, pair.Key), steps(file, pair.Value)
		if len(key) == 0 || len(value) == 0 {
			continue
		}
		sources[key[0].name] = parent.ImpliedProviderForUnqualifiedType(value[0].name).String()
		if len(key) > 1 {
			aliases[key[0].name] = append(aliases[key[0].name], key[0].name+"."+key[1].name)
		}
	}
	text := "terraform {\n required_providers {\n"
	for name, source := range sources {
		text += fmt.Sprintf("  %s = { source = %q, configuration_aliases = [%s] }\n", name, source, strings.Join(aliases[name], ", "))
	}
	return text + " }\n}\n"
}

// schemas describes every type by what the project writes in its blocks and reads from it.
func (w *world) schemas() *providers.GetProviderSchemaResponse {
	bodies, functions := map[string][]*hclsyntax.Body{}, map[string]providers.FunctionDecl{}
	// What the project reads from a value of an unknown kind, and from a part of a resource.
	all, deep := map[string]bool{}, map[string]bool{}
	dynamic := providers.FunctionParam{Type: cty.DynamicPseudoType, AllowNullValue: true, AllowUnknownValues: true}
	for file, body := range w.bodies {
		for _, block := range body.Blocks {
			blocks := append(hclsyntax.Blocks{block}, block.Body.Blocks...)
			for _, each := range blocks {
				if prefix, ok := typedBlocks[each.Type]; ok && len(each.Labels) == 2 {
					bodies[prefix+each.Labels[0]] = append(bodies[prefix+each.Labels[0]], each.Body)
				}
			}
			if block.Type == "provider" {
				bodies["provider"] = append(bodies["provider"], block.Body)
			}
			for _, each := range block.Body.Blocks {
				if each.Type == "provisioner" {
					bodies["provider"] = append(bodies["provider"], each.Body)
				}
			}
		}
		hclsyntax.VisitAll(body, func(node hclsyntax.Node) hcl.Diagnostics {
			switch n := node.(type) {
			case *hclsyntax.ScopeTraversalExpr:
				// What is read from a resource itself is known by its type.
				if ref, _ := addrs.ParseRef(n.Traversal); ref != nil {
					for i, each := range traversalSteps(file, ref.Remaining) {
						deep[each.name] = true
						if d := w.sites[spot{file, n.Traversal[0].SourceRange().Start.Byte}]; i == 0 && d != nil && d.Role == "iterator" {
							all[each.name] = true
						}
					}
				}
			case *hclsyntax.RelativeTraversalExpr:
				for _, each := range traversalSteps(file, n.Traversal) {
					all[each.name] = true
				}
			case *hclsyntax.FunctionCallExpr:
				if parts := strings.Split(n.Name, "::"); len(parts) == 3 {
					functions[parts[2]] = providers.FunctionDecl{VariadicParameter: &dynamic, ReturnType: cty.DynamicPseudoType}
				}
			}
			return nil
		})
	}
	bodies["data."+standIn], w.reads["data."+standIn] = nil, map[string]bool{"result": true}
	out := &providers.GetProviderSchemaResponse{ResourceTypes: map[string]providers.Schema{}, DataSources: map[string]providers.Schema{},
		EphemeralResourceTypes: map[string]providers.Schema{}, Functions: functions}
	for key, each := range bodies {
		schema := providers.Schema{Body: blockSchema(each, w.reads[key], all, deep)}
		switch kind, name, isPrefixed := strings.Cut(key, "."); {
		case key == "provider":
			out.Provider = schema
		case !isPrefixed:
			out.ResourceTypes[key] = schema
		case kind == "data":
			out.DataSources[name] = schema
		case kind == "ephemeral":
			out.EphemeralResourceTypes[name] = schema
		}
	}
	if out.Provider.Body == nil {
		out.Provider.Body = &configschema.Block{}
	}
	return out
}

var anything = &configschema.Attribute{Type: cty.DynamicPseudoType, Optional: true, Computed: true}

func blockSchema(bodies []*hclsyntax.Body, reads, all, deep map[string]bool) *configschema.Block {
	out := &configschema.Block{Attributes: map[string]*configschema.Attribute{}, BlockTypes: map[string]*configschema.NestedBlock{}}
	inner := map[string][]*hclsyntax.Body{}
	for _, body := range bodies {
		for name := range body.Attributes {
			out.Attributes[name] = anything
		}
		for _, block := range body.Blocks {
			if block.Type != "dynamic" || len(block.Labels) != 1 {
				inner[block.Type] = append(inner[block.Type], block.Body)
				continue
			}
			for _, content := range block.Body.Blocks {
				inner[block.Labels[0]] = append(inner[block.Labels[0]], content.Body)
			}
		}
	}
	for _, names := range []map[string]bool{reads, all} {
		for name := range names {
			if inner[name] == nil && name != "" {
				out.Attributes[name] = anything
			}
		}
	}
	for name, each := range inner {
		if out.Attributes[name] == nil {
			out.BlockTypes[name] = &configschema.NestedBlock{Nesting: configschema.NestingList, Block: *blockSchema(each, deep, all, deep)}
		}
	}
	return out
}
