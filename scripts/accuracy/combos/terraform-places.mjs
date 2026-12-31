// Small Terraform programs that put a name of each kind into each place where it can stand. In every program the same
// name stands for something of every kind. The comments say what it means; Terraform has to agree.

const KINDS = {
  variable: "var.size",
  local: "local.size",
  resource: "box_thing.size.id",
  resource_long: "resource.box_thing.size.id",
  data: "data.box_thing.size.id",
  output: "module.one.size",
  output_index: "module.many[0].size",
  output_key: "module.many[var.at].size",
  output_splat: "module.many[*].size",
};
const DECLARED = `variable "size" { # @def variable=size
  default = 1
}
variable "at" {
  default = 0
}
locals {
  size = 2 # @def local=size
}
resource "box_thing" "size" {} # @def resource=size
data "box_thing" "size" {} # @def data=size
module "one" {
  source = "./inner"
  size   = 1 # @goto inner=size
}
module "many" {
  source = "./inner"
  count  = 2
}
`;
const INNER = `variable "size" { # @def inner=size
  default = 1
}
output "size" { # @def output=size
  value = var.size # @goto inner=size
}
`;

const value = (text) => `locals {\n  result = ${text}\n}\n`;
const resource = (text) => `resource "box_thing" "user" {\n${text}\n}\n`;
// `{}` is the name, and the end of its line is free for the comment.
const PLACES = {
  value: value("{}"),
  parentheses: value("(\n    {}\n  )"),
  template: value('"a ${{}} b"'),
  heredoc: value("<<-EOT\n    size = ${{}}\n  EOT"),
  directive: value('"%{if {} != 1}size%{endif}"'),
  condition: value("{} == 1 ? 1 : 2"),
  argument: value("tostring({})"),
  list: value("[1, {}]"),
  object: value("{\n    size = {}\n  }"),
  key: value("{\n    ({}) = 1\n  }"),
  index: value("[1, 2, 3][{}]"),
  for_source: value("[for each_one in [{}] : each_one]"),
  for_value: value("[for each_one in [1] : {}]"),
  for_condition: value("[for each_one in [1] : each_one if {} == 1]"),
  attribute: resource("  size = {}"),
  block: resource("  part {\n    size = {}\n  }"),
  dynamic_source: resource('  dynamic "part" {\n    for_each = [{}]\n    content {}\n  }'),
  dynamic_content: resource('  dynamic "part" {\n    for_each = [1]\n    content {\n      size = {}\n    }\n  }'),
  precondition: resource(
    '  lifecycle {\n    precondition {\n      condition     = {} != 1\n      error_message = "no"\n    }\n  }',
  ),
  provisioner: resource('  provisioner "local-exec" {\n    command = {}\n  }'),
  output: 'output "result" {\n  value = {}\n}\n',
  module: 'module "user" {\n  source = "./inner"\n  size = [ # @goto inner=size\n    {}\n  ]\n}\n',
};
// Places that take an address, or a value that is known before anything is created.
const ADDRESSES = {
  depends_on: resource("  depends_on = [{}]"),
  quoted: resource('  depends_on = ["{}"]'),
  moved: "moved {\n  from = box_thing.old\n  to   = {}\n}\n",
};
const EARLY = {
  count: resource("  count = {}"),
  for_each: resource('  for_each = toset(["x${{}}"])'),
  provider: 'provider "box" {\n  size = {}\n}\n',
};
// Where a list can stand as well.
const ANY = [
  "value",
  "parentheses",
  "object",
  "for_source",
  "for_value",
  "attribute",
  "block",
  "dynamic_source",
  "output",
];
const TRIGGER = { trigger: resource("  lifecycle {\n    replace_triggered_by = [{}]\n  }") };

function program(kind, place, text, reference = KINDS[kind]) {
  const line = text.split("\n").findIndex((each) => each.includes("{}"));
  const marked = text.split("\n").with(line, `${text.split("\n")[line]} # @goto ${kind.split("_")[0]}=size`);
  return {
    id: `program-terraform-${kind}-${place}`.replaceAll("_", "-"),
    files: { "main.tf": DECLARED, "use.tf": marked.join("\n").replace("{}", () => reference), "inner/main.tf": INNER },
    run: true,
  };
}

export function* terraformPlaces() {
  for (const kind of Object.keys(KINDS))
    for (const [place, text] of Object.entries(PLACES))
      if (!kind.includes("_") || ANY.includes(place)) yield program(kind, place, text);
  for (const kind of ["variable", "local"])
    for (const [place, text] of Object.entries(EARLY)) yield program(kind, place, text);
  yield program("resource", "trigger", TRIGGER.trigger);
  for (const [place, text] of Object.entries(ADDRESSES)) yield program("resource", place, text, "box_thing.size");
  yield program("data", "depends_on", ADDRESSES.depends_on, "data.box_thing.size");
  yield {
    id: "program-terraform-variable-tfvars",
    files: { "main.tf": DECLARED, "terraform.tfvars": "size = 3 # @goto variable=size\n", "inner/main.tf": INNER },
    run: true,
  };
}
