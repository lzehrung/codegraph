// Small Terraform programs, each with one form that is easy to get wrong: a word that means something else in a loop, an
// override file, a path that only looks like a resource. An attack on the rules has found them. Terraform alone says what
// each name means.

const programs = [];
const add = (id, files, more = {}) =>
  programs.push({
    id: `program-terraform-form-${id}`,
    files: typeof files === "string" ? { "main.tf": files.trimStart() } : files,
    ...more,
    run: true,
  });
const out = (name, expr) => `output "${name}" { value = ${expr} }\n`;
const v = (name, expr = '"default"') => `variable "${name}" { default = ${expr} }\n`;
const loc = (name, expr) => `locals { ${name} = ${expr} }\n`;
const res = (name, expr = "1") => `resource "terraform_data" "${name}" { input = ${expr} }\n`;
const dat = (name) => `data "example_item" "${name}" {}\n`;
const mod = (name, source = "./child", body = "") => `module "${name}" {\n  source = "${source}"\n${body}}\n`;
const child = (main, contents = out("id", "1"), rest = {}) => ({ "main.tf": main, "child/main.tf": contents, ...rest });
const dyn = (body) => `resource "example_box" "main" {\n${body}\n}\n`;
const val = (id, file, text, more) =>
  add(id, { "main.tf": v("region") + out("show", "var.region"), [file]: text }, more);

add(
  "kind-same-label",
  child(
    res("same") +
      dat("same") +
      mod("same") +
      out("show", "[terraform_data.same.id, data.example_item.same.id, module.same.id]"),
  ),
);
add(
  "local-like-resource-type",
  loc("terraform_data", "2") + res("item") + out("show", "[local.terraform_data, terraform_data.item.input]"),
);
add("for-shadows-resource-type", res("item") + out("show", "[for terraform_data in [{item=0}] : terraform_data.item]"));
add("for-shadows-local-namespace", loc("item", "1") + out("show", "[for local in [{item=0}] : local.item]"));
add("for-shadows-var-namespace", v("item", "1") + out("show", "[for var in [{item=0}] : var.item]"));
add("for-shadows-module-namespace", child(mod("same") + out("show", "[for module in [{same=0}] : module.same]")));
add(
  "for-shadows-each",
  res("item", "2") +
    `resource "terraform_data" "repeat" {
  for_each = {entry=1}
  input = [for each in [{value=2}] : each.value]
}
`,
);
add("for-scope-collection", out("show", "[for local in [1] : [for local in [local] : local]]"));
add("for-collision-outer", out("show", "[for x in [1] : [for y in [2] : x + y]]"));
add("for-collision-inner", out("show", "[for x in [1] : [for y in [2] : x + y]]"));
add("for-collision-with-var", v("foo", "1") + out("show", "[for x in [2] : x + var.foo]"));
add("for-collision-with-module", child(mod("child") + out("show", "[for x in [2] : x + module.child.id]")));
add("for-two-iterators", v("item", "1") + out("show", "{for key, val in {x = 1} : key => val + var.item if val > 0}"));
add("for-computed-object-key", out("show", '[for elem in ["k"] : {(elem) = elem}]'));
add("for-bare-object-key", out("show", '[for elem in ["k"] : {elem = elem}]'));
add(
  "for-comprehension-in-heredoc",
  v("item", "[1]") + 'output "show" {\n  value = <<-EOT\n  %{ for x in var.item }${x}%{ endfor }\n  EOT\n}\n',
);
add(
  "template-for-shadows-namespace",
  v("item", '[{item="ok"}]') + out("show", '"%{ for var in var.item }${var.item}%{ endfor }"'),
);
add("template-nested-shadow", out("show", '"%{ for x in [1] }%{ for y in [x] }${x+y}%{ endfor }%{ endfor }"'));
add("templatefile-for", {
  "main.tf": v("item", "[1]") + out("show", 'templatefile("${path.module}/main.tftpl", {item = var.item})'),
  "main.tftpl": "%{ for x in item }${x}%{ endfor }\n",
});
add("templatefile-two-callers", {
  "main.tf":
    out("a", 'templatefile("${path.module}/main.tftpl", {item = 1})') +
    out("b", 'templatefile("${path.module}/main.tftpl", {item = 2})'),
  "main.tftpl": "${item}\n",
});
add(
  "dynamic-default",
  v("item", "[1]") +
    dyn(`  dynamic "part" {
    for_each = var.item
    content { value = part.value }
  }`),
);
add(
  "dynamic-explicit",
  v("item", "[1]") +
    dyn(`  dynamic "part" {
    for_each = var.item
    iterator = one
    content { value = one.value }
  }`),
);
add(
  "dynamic-nested",
  v("item", "[[1]]") +
    dyn(`  dynamic "part" {
    for_each = var.item
    iterator = outer
    content {
      dynamic "inner" {
        for_each = outer.value
        iterator = inner
        content { value = inner.value }
      }
    }
  }`),
);
add(
  "dynamic-iterator-shadows-var",
  v("item", "[1]") +
    dyn(`  dynamic "part" {
    for_each = var.item
    iterator = var
    content { value = var.value }
  }`),
);
add(
  "dynamic-for-capture",
  v("item", "[1]") +
    dyn(`  dynamic "part" {
    for_each = var.item
    iterator = one
    content { value = [for two in [1] : one.value + two] }
  }`),
);
add("module-count-full-splat", child(mod("net", "./child", "  count = 1\n") + out("show", "module.net[*].id")));
add("module-count-attr-splat", child(mod("net", "./child", "  count = 1\n") + out("show", "module.net.*.id")));
add("module-count-splat-index", child(mod("net", "./child", "  count = 1\n") + out("show", "module.net.*.id[0]")));
add("module-single-splat", child(mod("net") + out("show", "module.net[*].id")));
add("module-single-attr-splat", child(mod("net") + out("show", "module.net.*.id")));
add(
  "module-map-splat-values",
  child(mod("net", "./child", "  for_each = {id=1}\n") + out("show", "values(module.net)[*].id")),
);
add("module-map-splat-map", child(mod("net", "./child", "  for_each = {id=1}\n") + out("show", "module.net[*].id.id")));
add("module-output-quoted-index", child(mod("net") + out("show", 'module.net["id"]')));
add("module-output-paren-index", child(mod("net") + out("show", 'module.net[("id")]')));
add("module-output-constant-computed", child(mod("net") + out("show", 'module.net["${"id"}"]')));
add(
  "module-output-conditional-index",
  child(mod("net") + out("show", 'module.net[true ? "id" : "alternate"]'), out("id", "1") + out("alternate", "2")),
);
add(
  "module-map-instance-overlap",
  child(mod("net", "./child", "  for_each = {id=1}\n") + out("show", 'module.net["id"].id')),
);
add("module-map-instance-dot", child(mod("net", "./child", "  for_each = {id=1}\n") + out("show", "module.net.id.id")));
add(
  "module-map-each-key",
  child(
    mod("net", "./child", "  for_each = {id=1}\n") +
      `resource "terraform_data" "repeat" {\n for_each = {id=1}\n input = module.net[each.key].id\n}\n`,
  ),
);
add("module-whole-output", child(mod("net") + out("show", "module.net")));
add("module-whole-local", child(mod("net") + loc("value", "module.net") + out("show", "local.value.id")));
add(
  "module-whole-for",
  child(mod("net", "./child", "  for_each = {id=1}\n") + out("show", "[for instance in module.net : instance.id]")),
);
add("module-whole-instance", child(mod("net", "./child", "  for_each = {id=1}\n") + out("show", "module.net.id")));
add("module-parenthesized", child(mod("net") + out("show", "(module.net).id")));
add("module-after-comment", child(mod("net") + out("show", "module /* A */ . /* B */ net /* C */ . /* D */ id")));
add(
  "module-multiple-callers",
  child(
    mod("a", "./child", "  item = 1\n") +
      mod("b", "./child", "  item = 2\n") +
      out("show", "[module.a.id,module.b.id]"),
    v("item", "0") + out("id", "var.item"),
  ),
);
add("module-sibling-source", {
  "main.tf": mod("outer", "./outer") + out("show", "module.outer.id"),
  "outer/main.tf": mod("inner", "../child") + out("id", "module.inner.id"),
  "child/main.tf": out("id", "1"),
});
add("override-local", { "main.tf": loc("item", "1") + out("show", "local.item"), "override.tf": loc("item", "2") });
add(
  "override-module-source",
  child(mod("net") + out("show", "module.net.id"), out("id", "1"), {
    "override.tf": mod("net", "./other"),
    "other/main.tf": out("id", "2"),
  }),
);
add(
  "override-module-count",
  child(mod("net") + out("show", "module.net[0].id"), out("id", "1"), {
    "override.tf": 'module "net" { count = 1 }\n',
  }),
);
add("override-multiple", {
  "main.tf": v("item", "1") + out("show", "var.item"),
  "a_override.tf": v("item", "2"),
  "z_override.tf": v("item", "3"),
});
add("moved-address", res("new") + "moved {\n from = terraform_data.old\n to = terraform_data.new\n}\n");
add(
  "moved-child-address",
  child(mod("net") + "moved {\n from = terraform_data.old\n to = module.net.terraform_data.new\n}\n", res("new")),
);
add("import-builtin", res("item") + 'import {\n to = terraform_data.item\n id = "existing"\n}\n');
add(
  "import-with-each-index",
  'resource "terraform_data" "item" {\n for_each = {one=1}\n input = 1\n}\n' +
    loc("items", '{one="existing"}') +
    "import {\n for_each = local.items\n to = terraform_data.item[each.key]\n id = each.value\n}\n",
);
add(
  "removed-child-address",
  child(
    mod("net") + "removed {\n from = module.net.terraform_data.old\n lifecycle { destroy = false }\n}\n",
    out("id", "1"),
  ),
);
add(
  "check-data-local",
  dat("outer") +
    'check "health" {\n data "example_item" "item" {}\n assert {\n condition = data.example_item.item.id != data.example_item.outer.id\n error_message = "bad"\n }\n}\n' +
    out("show", "data.example_item.outer.id"),
);
add(
  "check-data-rename-capture",
  dat("item") +
    'check "health" {\n data "example_item" "nearby" {}\n assert {\n condition = data.example_item.item.id != data.example_item.nearby.id\n error_message = "bad"\n }\n}\n',
);
add(
  "provider-alias",
  'terraform {\n required_providers { example = { source = "hashicorp/example" } }\n}\nprovider "example" { alias = "west" }\nresource "example_item" "main" { provider = example.west }\n',
);
add(
  "provider-config-alias",
  child(
    'terraform {\n required_providers { example = { source = "hashicorp/example" } }\n}\nprovider "example" { alias = "west" }\n' +
      mod("net", "./child", "  providers = { example.custom = example.west }\n"),
    'terraform {\n required_providers {\n example = {\n source = "hashicorp/example"\n configuration_aliases = [example.custom]\n }\n }\n}\nresource "example_item" "item" { provider = example.custom }\n',
  ),
);
add(
  "ephemeral",
  child(
    mod("net"),
    'ephemeral "example_item" "item" {}\noutput "show" {\n value = ephemeral.example_item.item.id\n ephemeral = true\n}\n',
  ),
);
add(
  "validation-self",
  'variable "item" {\n default = 1\n validation {\n condition = var.item > 0\n error_message = "Item must be positive."\n }\n}\n',
);
add(
  "validation-other-var",
  v("floor", "0") +
    'variable "item" {\n default = 1\n validation {\n condition = var.item > var.floor\n error_message = "Item must be positive."\n }\n}\n',
);
// A call in a dependency list orders the call, but a word behind it names an output.
const calls =
  mod("one") + mod("many", "./child", "  count = 1\n") + mod("named", "./child", "  for_each = { a = 1 }\n");
const order = '  depends_on = [module.one.id, module.many[0].id, module.named["a"].id]\n';
add("depends-on-output-in-resource", child(calls + `resource "terraform_data" "other" {\n${order}}\n`));
add("depends-on-output-in-data", child(calls + `data "example_item" "other" {\n${order}}\n`));
add("depends-on-output-in-module", child(calls + mod("other", "./child", order)));
add("depends-on-output-in-output", child(calls + `output "other" {\n  value = 1\n${order}}\n`));

add("depends-on-quoted", res("item") + 'resource "terraform_data" "other" { depends_on = ["terraform_data.item"] }\n');
add(
  "depends-on-prefixed-quoted",
  res("item") + 'resource "terraform_data" "other" { depends_on = ["resource.terraform_data.item"] }\n',
);
add(
  "depends-on-index-quoted",
  'resource "terraform_data" "item" { count = 1 }\nresource "terraform_data" "other" { depends_on = ["terraform_data.item[0]"] }\n',
);
add(
  "lifecycle-ignore-changes",
  v("item", "1") +
    'resource "terraform_data" "main" {\n input = var.item\n lifecycle { ignore_changes = [input] }\n}\n',
);
add(
  "lifecycle-replace-triggered",
  res("item") + 'resource "terraform_data" "main" {\n lifecycle { replace_triggered_by = [terraform_data.item] }\n}\n',
);
add(
  "lifecycle-self",
  v("item", "1") +
    'resource "terraform_data" "main" {\n input = var.item\n lifecycle {\n postcondition {\n condition = self.input == var.item\n error_message = "bad"\n }\n }\n}\n',
);
add("unicode-and-hyphens", v("cr\u00e8me-br\u00fbl\u00e9e", "1") + out("show", "var.cr\u00e8me-br\u00fbl\u00e9e"));
add(
  "unicode-distinct-forms",
  v("caf\u00e9", "1") + v("caf\u0065\u0301", "2") + out("show", "[var.caf\u00e9,var.caf\u0065\u0301]"),
);
val("values-automatic", "terraform.tfvars", 'region = "west"\n');
val("values-auto-crlf", "local.auto.tfvars", 'region = "west"\r\n');
val("values-nested", "env/prod.tfvars", 'region = "west"\n', { varFiles: { "^env/.*$": "." } });
val("values-json", "terraform.tfvars.json", '{"region":"west"}\n');
val("values-json-escaped", "terraform.tfvars.json", '{"\\u0072egion":"west"}\n');
val("values-bom", "terraform.tfvars", '\uFEFFregion = "west"\n');
val("values-empty", "terraform.tfvars", "");
add("module-same-name-without-cycle", {
  "main.tf": mod("same", "./outer") + out("show", "module.same.id"),
  "outer/main.tf": mod("same", "../child") + out("id", "module.same.id"),
  "child/main.tf": out("id", "1"),
});
add("module-output-hyphen", child(mod("net") + out("show", 'module.net["out-id"]'), out("out-id", "1")));
add("module-output-escaped-index", child(mod("net") + out("show", 'module.net["\\u0069d"]')));
add(
  "legacy-quoted-nested-module-address",
  child(mod("net") + 'resource "terraform_data" "other" { depends_on = ["module.net"] }\n', res("item")),
);
add(
  "provider-alias-resource-decoy",
  'provider "example" { alias = "west" }\nresource "example" "west" {}\nresource "example_item" "main" { provider = example.west }\n',
);
add(
  "provider-map-resource-decoy",
  child(
    'provider "example" { alias = "west" }\nresource "example" "west" {}\n' +
      mod("net", "./child", "  providers = { example = example.west }\n"),
    'resource "example_item" "item" {}\n',
  ),
);
add(
  "lifecycle-ignore-resource-decoy",
  'resource "tags" "name" {}\nresource "example_item" "main" {\n tags = { name = "ignored" }\n lifecycle { ignore_changes = [tags.name] }\n}\n',
);
add(
  "module-escaped-source",
  child(
    mod("net", "./ch\\u0069ld", "  item = 2\n") + out("show", "module.net.id"),
    v("item", "1") + out("id", "var.item"),
  ),
);
add("unquoted-variable-label", "variable item { default = 1 }\n" + out("show", "var.item"));
add("escaped-variable-label", 'variable "it\\u0065m" { default = 1 }\n' + out("show", "var.item"));
add(
  "astral-before-identifier",
  v("item", "1") + out("show", '["\\u{1f642}", var.item]'.replace("\\u{1f642}", "\u{1f642}")),
);
add(
  "local-null-operator-with-comment",
  loc("a", "1") + loc("b", "2") + out("show", "local.a != null /* before else */ ? local.a : local.b"),
);
add("for-literal-true", out("a", "[for x in [1] : x]") + out("b", "true"));
add("for-literal-null", out("a", "[for x in [1] : x]") + out("b", "null"));
add(
  "dynamic-literal-false",
  dyn(`  dynamic "part" {
    for_each = [false]
    iterator = x
    content { value = x.value }
  }`),
);
add(
  "unused-scoped-data-collision",
  dat("item") +
    'check "health" {\n data "example_item" "nearby" {}\n assert {\n condition = data.example_item.nearby.id != ""\n error_message = "bad"\n }\n}\n',
);

/** See the top of this file. */
export const terraformForms = programs;
