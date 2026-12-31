"""One statement of a file: it runs, and then each name in it gets its meaning."""
import re

from pglast import Error as ParseError

from reader import CLOSE, OPEN, Reader, moved, raw_statements
from trees import inner, parse, raw_nodes, within

QUERIES = {"SelectStmt", "InsertStmt", "UpdateStmt", "DeleteStmt", "MergeStmt"}
MAKERS = {"CreateStmt", "IndexStmt", "CreateEnumStmt", "CreateSchemaStmt", "CreateTrigStmt", "CreatePolicyStmt", "AlterTableStmt", "RenameStmt"}
TABLES = {"RangeVar", "relation", "view", "rel", "sequence", "pktable", "name"}
# Statements that only name what is there already, beside tables and columns that every statement can name.
OBJECTS = {"OBJECT_TABLE", "OBJECT_VIEW", "OBJECT_MATVIEW", "OBJECT_INDEX", "OBJECT_SEQUENCE", "OBJECT_FOREIGN_TABLE"}
CALLABLE = {"OBJECT_FUNCTION", "OBJECT_PROCEDURE", "OBJECT_ROUTINE", "OBJECT_AGGREGATE"}
ON_TABLE = {"OBJECT_TRIGGER": ("trigger", "tg"), "OBJECT_POLICY": ("policy", "pol"), "OBJECT_TABCONSTRAINT": ("constraint", "con")}


def words(node):
    """The written parts of a name, whatever node holds them."""
    if isinstance(node, dict) and "List" in node:
        node = node["List"].get("items", [])
    if isinstance(node, dict) and "ObjectWithArgs" in node:
        node = node["ObjectWithArgs"]["objname"]
    if isinstance(node, dict) and "TypeName" in node:
        node = node["TypeName"]["names"]
    if isinstance(node, dict):
        node = [node]
    return [part["String"]["sval"] for part in node if "String" in part]


class Statement:
    def __init__(self, world, index, base, text, prepare, view):
        self.world, self.index, self.base, self.text, self.view = world, index, base, text, view
        self.prepare = prepare or "$1" in re.sub(r"\$(\w*)\$.*?\$\1\$", "", text, flags=re.S)

    def read(self):
        self.raw = moved(raw_statements(self.view + self.text)[0], len(self.view))
        self.reader = Reader(self.world, self.index, self.base, self.text)

    def run(self):
        world, place = self.world, (self.index, self.base)
        try:
            self.read()
        except (ParseError, IndexError) as error:
            return world.fail(place, len(self.text), str(error))
        self.kind, self.node = inner(self.raw)
        if self.kind == "TransactionStmt":
            return None
        world.scope = {}
        for _, node in raw_nodes(self.raw, TABLES):
            if "relname" in node:
                world.relation(node)
        before, world.scope = world.scope, {}
        self.before()
        prefix = "prepare judge_statement as " if self.prepare and self.kind in QUERIES else self.view
        trees, error = world.execute(prefix + self.text)
        if error and self.kind == "DropStmt" and "other objects depend on it" in error:
            # PostgreSQL knows what is meant, and the project has a database that lets it go.
            trees, error = world.execute(f"{self.text} cascade")
        if prefix.startswith("prepare") and not error:
            world.cursor.execute("deallocate judge_statement")
        if error:
            return world.fail(place, len(self.text), error)
        self.explain(before, [moved(parse(tree), len(prefix)) for source, tree in trees if source == prefix + self.text])
        return None

    def ran(self, tree):
        """Explains a statement that a DO block has run already, if what it names is still there."""
        self.kind, self.node = inner(self.raw)
        removes = any(each["AlterTableCmd"]["subtype"].startswith("AT_Drop") for each in self.node.get("cmds", []))
        if self.kind in MAKERS and not removes:
            self.gone, self.kinds, self.columns, self.world.scope = [], {}, set(), {}
            if self.kind == "RenameStmt" and not self.renamed():
                return
            self.explain({}, [tree])

    def renamed(self):
        """What a rename in a DO block has renamed, asked for by its new name."""
        world, node = self.world, self.node
        kind, relation = node["renameType"], node.get("relation")
        if kind == "OBJECT_TABLE":
            oid = world.relation({**relation, "relname": node["newname"]})
            self.old = {tuple(filter(None, [relation.get("schemaname"), relation["relname"]])): oid}
            self.gone.append((world.relation_kind(oid) if oid else "table", [("rel", oid)], [relation["relname"]]))
        elif kind == "OBJECT_COLUMN":
            self.gone.append(("column", world.column_named(world.relation(relation), node["newname"]), [node["subname"]]))
        return bool(self.gone)

    def explain(self, before, trees):
        self.old = before
        # What was there before the statement: IF NOT EXISTS leaves it as it is.
        self.present = {("rel", oid) for oid in before.values() if oid}
        self.reader.declare_locals(self.raw)
        self.definitions()
        for tree in trees:
            self.queries(tree)
        self.relations()
        self.others()

    # Helpers.
    def oid(self, node):
        name = tuple(filter(None, [node.get("schemaname"), node["relname"]]))
        return self.old.get(name) or self.world.relation(node)

    def place(self, i):
        return self.reader.place(i)

    def declare(self, key, i, kind, is_skipped=False):
        is_skipped = is_skipped or self.kind != "ViewStmt" and key in self.present
        self.world.declare(key, self.place(i), kind, self.reader.tokens[i].name, is_skipped)

    def named(self, i, kind, keys):
        """A name with its schema in front."""
        chain = self.reader.chain(i)
        use = self.world.removed if self.kind == "DropStmt" else self.world.use
        use(self.place(chain[-1]), kind, keys)
        if len(chain) > 1:
            self.world.use_schema(self.place(chain[0]), self.reader.tokens[chain[0]].name)

    def after(self, *kinds):
        """The token behind the first of some keywords."""
        return next(i for i, token in enumerate(self.reader.tokens) if token.kind in kinds) + 1

    def optional(self, i):
        """Steps over IF [NOT] EXISTS, CONCURRENTLY and ONLY."""
        while self.reader.tokens[i].kind in ("IF_P", "NOT", "EXISTS", "CONCURRENTLY", "ONLY"):
            i += 1
        return i

    def queries(self, tree):
        """The query in a statement: the statement itself, or what a view or a new table is made from."""
        utility = tree["utilityStmt"]
        raw = self.raw
        if utility:
            query = utility.get("query") or utility.get("ctas") or utility.get("funcexpr")
            if utility[""] == "CALLSTMT":
                for node in within(utility["funcexpr"]):
                    if node[""] == "FUNCEXPR" and node["location"] >= 0:
                        self.reader.call(self.node["funccall"], node["funcid"])
                return
            if not isinstance(query, dict) or query[""] != "QUERY":
                return
            tree, raw = query, self.node["query"]
        elif self.kind == "ViewStmt":
            raw = self.node["query"]
        elif self.kind not in QUERIES:
            return
        reader = self.reader
        level = reader.query(tree, raw)
        if self.kind in ("ViewStmt", "CreateTableAsStmt"):
            target = self.node["view"] if self.kind == "ViewStmt" else self.node["into"]["rel"]
            relation = self.world.relation(target)
            names = self.node.get("aliases") or self.node.get("into", {}).get("colNames") or []
            places = reader.listed(reader.start(target), len(names)) if names else []
            for i in places:
                reader.local_name(i, "output")
            count = self.world.one("select max(attnum) from pg_attribute where attrelid = %s", relation) or 0
            for number in range(1, count + 1):
                keys = [reader.local(places[number - 1])] if number <= len(places) else level.output(number)
                self.world.views[("column", relation, number)] = keys

    def relations(self):
        """Every table that the statement names outside of a query, and those of its FROM lists."""
        ctes = {node["ctename"] for _, node in raw_nodes(self.raw, {"CommonTableExpr"})}
        for _, node in raw_nodes(self.raw, TABLES):
            if "relname" not in node or node["location"] < 0 or node["relname"] in ctes and "schemaname" not in node:
                continue
            chain = self.reader.chain(self.reader.start(node))
            oid = self.oid(node)
            kind = self.world.relation_kind(oid) if oid else "table"
            if self.place(chain[-1]) not in self.world.sites:
                self.named(chain[0], self.kinds.get(oid, kind), [("rel", oid)])
            if "alias" in node and oid:
                self.world.owner(self.place(self.reader.alias("RangeVar", node)), ("rel", oid))

    # What a statement removes or renames has to be asked for before it runs.
    def before(self):
        world, node = self.world, self.node
        self.gone, self.kinds, self.columns = [], {}, set()
        kind = node.get("removeType") or node.get("renameType") or node.get("objtype") or node.get("objectType")
        for _, relation in raw_nodes(self.raw, {"relation"}):
            oid = world.relation(relation) if "relname" in relation else None
            if oid:
                self.kinds[oid] = world.relation_kind(oid)
        objects = node.get("objects") or [node["object"]] if "object" in node or "objects" in node else []
        if node.get("targtype") == "ACL_TARGET_ALL_IN_SCHEMA":
            kind = "OBJECT_SCHEMA"
        for each in objects:
            name = words(each) if not isinstance(each, str) else [each]
            if "RangeVar" in each:
                continue
            if kind in OBJECTS and name:
                oid = world.relation({"relname": name[-1], "schemaname": name[-2] if len(name) > 1 else None})
                self.gone.append((world.relation_kind(oid) if oid else "table", ("rel", oid), name))
            elif kind in CALLABLE:
                found = world.named("proc", "proname", name)
                self.gone.append(("function", self.overload(found, each), name))
            elif kind in ("OBJECT_TYPE", "OBJECT_DOMAIN"):
                self.gone.append(("type", ("type", next(iter(world.named("type", "typname", name)), None)), name))
            elif kind == "OBJECT_SCHEMA" and name:
                self.gone.append(("schema", ("schema", world.one("select oid from pg_namespace where nspname = %s", name[0])), name))
            elif kind in ON_TABLE and len(name) > 1:
                table = {"relname": name[-2], "schemaname": name[-3] if len(name) > 2 else None}
                self.gone.append((kind, self.on_table(kind, world.relation(table), name[-1]), name))
            elif kind == "OBJECT_COLUMN" and len(name) > 1:
                table = {"relname": name[-2], "schemaname": name[-3] if len(name) > 2 else None}
                self.gone.append(("column", (world.relation(table), name[-1]), name))
        if self.kind == "RenameStmt" and "subname" in node:
            relation = world.relation(node["relation"]) if "relation" in node else None
            if kind == "OBJECT_COLUMN":
                self.gone.append(("column", world.column_named(relation, node["subname"]), [node["subname"]]))
            elif kind in ON_TABLE:
                self.gone.append((ON_TABLE[kind][0], [self.on_table(kind, relation, node["subname"])], [node["subname"]]))
        if self.kind == "AlterTableStmt":
            relation = world.relation(node["relation"])
            for each in node["cmds"]:
                command = each["AlterTableCmd"]
                if command["subtype"] == "AT_AddColumn" and relation:
                    name = command["def"]["ColumnDef"]["colname"]
                    self.columns.add((relation, world.one("select attnum from pg_attribute where attrelid = %s and attname = %s", relation, name)))
                if command["subtype"] in ("AT_DropColumn", "AT_DropConstraint") and relation:
                    is_column = command["subtype"] == "AT_DropColumn"
                    keys = world.column_named(relation, command["name"]) if is_column else [world.constraint(relation, command["name"])]
                    command["keys"] = keys
        if self.kind == "CreateFunctionStmt":
            self.found = world.named("proc", "proname", words(node["funcname"]))
            for function in self.found if node.get("replace") else []:
                world.check_function(function)
        if self.kind == "DropStmt":
            for _, (_, function), _ in [each for each in self.gone if each[0] == "function"]:
                world.check_function(function)
            if kind == "OBJECT_SCHEMA" or node.get("behavior") == "DROP_CASCADE":
                world.check_functions()
            elif kind in ("OBJECT_TRIGGER", "OBJECT_TABLE"):
                world.check_functions(final=False)
        world.scope = {}

    def on_table(self, kind, relation, name):
        table, prefix = ON_TABLE[kind]
        owner = f"{prefix}relid"
        return (table, self.world.one(f"select oid from pg_{table} where {owner} = %s and {prefix}name = %s", relation, name))

    def overload(self, found, node):
        """The function that a name with its types means."""
        if len(found) != 1 and "objargs" in node.get("ObjectWithArgs", {}):
            types = [".".join(words(each)) for each in node["ObjectWithArgs"]["objargs"]]
            for oid in found:
                same = self.world.one("select array_to_string(array(select t::regtype::oid from unnest(%s) t), ' ') = proargtypes::text from pg_proc where oid = %s", types, oid)
                if same:
                    return ("fn", oid)
        return ("fn", next(iter(found))) if len(found) == 1 else ("fn", None)

    # What a statement makes.
    def definitions(self):
        make = getattr(self, f"make_{self.kind}", None)
        if make:
            make(self.node)

    def relation_name(self, node, kind):
        oid = self.world.relation(node)
        chain = self.reader.chain(self.reader.start(node))
        self.declare(("rel", oid), chain[-1], kind)
        if len(chain) > 1:
            self.world.use_schema(self.place(chain[0]), self.reader.tokens[chain[0]].name)
        return oid

    def make_CreateStmt(self, node):
        oid = self.relation_name(node["relation"], "table")
        elements = [inner(each) for each in node.get("tableElts", [])]
        # A constraint can stand in front of its columns.
        for kind, element in elements:
            if kind == "ColumnDef":
                self.column_definition(oid, element)
        for kind, element in elements:
            for each in element.get("constraints", []) if kind == "ColumnDef" else []:
                self.constraint_definition(oid, each["Constraint"])
            if kind == "Constraint":
                self.constraint_definition(oid, element)
            elif kind == "TableLikeClause":
                source = self.world.relation(element["relation"])
                rows = self.world.ask(
                    "select c.attnum, s.attnum from pg_attribute c join pg_attribute s using (attname) where c.attrelid = %s and s.attrelid = %s and c.attnum > 0",
                    oid, source,
                )
                self.world.copies.update({("column", oid, own): ("column", source, other) for own, other in rows})
        partition = node.get("partspec")
        if partition:
            i = self.after("PARTITION")
            for word, each in zip(self.reader.listed(i, len(partition["partParams"])), partition["partParams"]):
                if each["PartitionElem"].get("name"):
                    self.world.use(self.place(word), "column", self.world.column_named(oid, each["PartitionElem"]["name"]))

    def make_CreateForeignTableStmt(self, node):
        self.make_CreateStmt(node["base"])

    def make_DefineStmt(self, node):
        """CREATE AGGREGATE, and the functions that do its work."""
        if node["kind"] != "OBJECT_AGGREGATE":
            return
        world, reader = self.world, self.reader
        chain = reader.chain(self.after("AGGREGATE"))
        made = [oid for oid in world.named("proc", "proname", words(node["defnames"])) if ("fn", oid) not in world.entities]
        if len(chain) > 1:
            world.use_schema(self.place(chain[0]), reader.tokens[chain[0]].name)
        if len(made) != 1:
            return world.doubt(self.place(chain[-1]), "function", "nobody knows which function it made")
        self.declare(("fn", made[0]), chain[-1], "function")
        for each in node["definition"]:
            option = each["DefElem"]
            if option["defname"].endswith("func") and "TypeName" in option.get("arg", {}):
                found = list(world.named("proc", "proname", words(option["arg"])))
                self.named(reader.start(option["arg"]["TypeName"]), "function", [("fn", found[0])] if len(found) == 1 else [])

    def column_definition(self, oid, node):
        i = self.reader.start(node)
        number = self.world.one("select attnum from pg_attribute where attrelid = %s and attname = %s", oid, node["colname"])
        self.declare(("column", oid, number), i, "column", ("rel", oid) in self.present and self.kind == "CreateStmt" or (oid, number) in self.columns)

    def constraint_definition(self, oid, node):
        reader, world = self.reader, self.world
        i = reader.start(node)
        if node.get("conname"):
            i = reader.find(node["conname"], i + 1)
            self.declare(world.constraint(oid, node["conname"]), i, "constraint")
        for field, relation in (("keys", oid), ("fk_attrs", oid), ("pk_attrs", self.oid(node["pktable"]) if "pktable" in node else None)):
            for each in node.get(field, []):
                name = each["String"]["sval"]
                start = i if field != "pk_attrs" else max(i, reader.chain(reader.start(node["pktable"]))[-1])
                i = reader.find(name, start + 1)
                world.use(self.place(i), "column", world.column_named(relation, name))
        if "raw_expr" in node and node["contype"] in ("CONSTR_CHECK", "CONSTR_GENERATED"):
            self.probe(oid, reader.seek(OPEN, i))

    def probe(self, oid, i, tables="{0}"):
        """An expression that stands for itself, such as a CHECK: PostgreSQL reads it as a query over its table."""
        reader = self.reader
        end = reader.closing(i) if reader.tokens[i].kind == OPEN else len(reader.tokens) - 1
        start, stop = reader.tokens[i].start, reader.tokens[end].end
        name = self.world.one("select %s::regclass", oid)
        head = "select "
        text = f"{head}{self.text[start:stop]} from {tables.format(name)}"
        trees, error = self.world.execute(text)
        if error:
            return
        part = Reader(self.world, self.index, self.base + start - len(head), " " * len(head) + self.text[start:stop])
        raw = raw_statements(text)[0]
        for item in raw["SelectStmt"]["fromClause"]:
            item["RangeVar"]["given"] = True
        part.declare_locals({"SelectStmt": {**raw["SelectStmt"], "fromClause": []}})
        part.query(next(parse(tree) for source, tree in trees if source == text), raw)
        for _, node in raw_nodes(raw["SelectStmt"].get("targetList"), {"RangeVar"}):
            chain = part.chain(part.start(node))
            named = self.world.relation(node)
            self.world.use(part.place(chain[-1]), self.world.relation_kind(named), [("rel", named)])

    def make_AlterTableStmt(self, node):
        reader, world = self.reader, self.world
        oid = self.oid(node["relation"])
        i = reader.chain(reader.start(node["relation"]))[-1] if "location" in node["relation"] else 2
        for each in node["cmds"]:
            command = each["AlterTableCmd"]
            kind, definition = inner(command.get("def", {}))
            if command["subtype"] == "AT_AddColumn":
                self.column_definition(oid, definition)
                for constraint in definition.get("constraints", []):
                    self.constraint_definition(oid, constraint["Constraint"])
                i = reader.start(definition)
            elif command["subtype"] == "AT_AddConstraint":
                self.constraint_definition(oid, definition)
                i = reader.start(definition)
            elif command.get("name"):
                i = reader.find(command["name"], i + 1)
                if "Constraint" in command["subtype"]:
                    world.use(self.place(i), "constraint", command.get("keys") or [world.constraint(oid, command["name"])])
                elif "Trig" in command["subtype"]:
                    world.use(self.place(i), "trigger", [self.on_table("OBJECT_TRIGGER", oid, command["name"])])
                else:
                    world.use(self.place(i), "column", command.get("keys") or world.column_named(oid, command["name"]))

    def make_IndexStmt(self, node):
        reader, world = self.reader, self.world
        oid = world.relation(node["relation"])
        i = reader.start(node["relation"])
        if node.get("idxname"):
            schema = node["relation"].get("schemaname") or world.one("select relnamespace::regnamespace::text from pg_class where oid = %s", oid)
            index = world.relation({"relname": node["idxname"], "schemaname": schema})
            self.declare(("rel", index), i - 2 - (reader.tokens[i - 1].kind == "ONLY"), "index")
        for field in ("indexParams", "indexIncludingParams"):
            elements = node.get(field, [])
            for word, each in zip(reader.listed(i, len(elements)) if elements else [], elements):
                name = each["IndexElem"].get("name")
                operators = None
                if "opclass" in each["IndexElem"]:
                    operators = reader.find(words(each["IndexElem"]["opclass"])[0], word + 1)
                    world.use(self.place(reader.chain(operators)[-1]), "setting", [])
                if name:
                    world.use(self.place(word), "column", world.column_named(oid, name))
                else:
                    self.probe_until(oid, word, operators)
                i = word
        if "whereClause" in node:
            self.probe(oid, reader.seek("WHERE", i) + 1)

    def probe_until(self, oid, i, end=None):
        """An expression in a list, up to its comma, the end of the list or the word `end`."""
        tokens, start, depth = self.reader.tokens, i, 0
        while i != end and (depth or tokens[i].kind not in ("ASCII_44", CLOSE, "ASC", "DESC")):
            depth += {OPEN: 1, CLOSE: -1}.get(tokens[i].kind, 0)
            i += 1
        rest, self.reader.tokens = self.reader.tokens, tokens[:i]
        self.probe(oid, start)
        self.reader.tokens = rest

    def make_ViewStmt(self, node):
        if not self.view:
            self.relation_name(node["view"], "view")

    def make_CreateTableAsStmt(self, node):
        self.relation_name(node["into"]["rel"], "view" if node.get("objtype") == "OBJECT_MATVIEW" else "table")

    def make_CreateFunctionStmt(self, node):
        reader, world = self.reader, self.world
        name = words(node["funcname"])
        now = world.named("proc", "proname", name)
        made = [oid for oid, version in now.items() if self.found.get(oid) != version]
        i = reader.chain(self.after("FUNCTION", "PROCEDURE"))
        if len(i) > 1:
            world.use_schema(self.place(i[0]), reader.tokens[i[0]].name)
        if len(made) != 1:
            return world.doubt(self.place(i[-1]), "function", "nobody knows which function it made")
        function = made[0]
        self.declare(("fn", function), i[-1], "function")
        places = world.parameters[function] = {}
        for each in node.get("parameters", []):
            parameter = each["FunctionParameter"]
            if parameter.get("name"):
                word = reader.start(parameter["argType"]) - 1
                while reader.tokens[word].name != parameter["name"]:
                    word -= 1
                self.declare(("local", self.place(word)), word, "parameter")
                places[parameter["name"]] = self.place(word)
        options = {each["DefElem"]["defname"]: each["DefElem"] for each in node.get("options", [])}
        language = options.get("language", {}).get("arg", {}).get("String", {}).get("sval", "sql")
        world.checked.discard(function)
        if "as" in options and language in ("sql", "plpgsql"):
            token = reader.tokens[reader.seek("SCONST", reader.at[options["as"]["location"]])]
            quote = re.match(r"\$\w*\$|'", self.text[token.start :])
            if quote and (quote[0] != "'" or "''" not in self.text[token.start : token.end][1:-1]):
                body = self.text[token.start + quote.end() : token.end - quote.end()]
                base = self.base + token.start + quote.end()
                world.bodies.append((self.index, base, body))
                world.functions[function] = (self.index, base, body, language)

    def make_DoStmt(self, node):
        from body import read_body

        token = self.reader.tokens[self.reader.seek("SCONST", 0)]
        quote = re.match(r"\$\w*\$|'", self.text[token.start :])[0]
        body = self.text[token.start + len(quote) : token.end - len(quote)]
        base = self.base + token.start + len(quote)
        self.world.bodies.append((self.index, base, body))
        trees = [(source, tree) for source, tree in self.world.read_trees() if source != self.text]
        read_body(self.world, None, self.index, base, body, "plpgsql", trees, [])

    def make_CreateTrigStmt(self, node):
        reader, world = self.reader, self.world
        oid = world.relation(node["relation"])
        i = self.after("TRIGGER")
        self.declare(self.on_table("OBJECT_TRIGGER", oid, node["trigname"]), i, "trigger")
        for each in node.get("columns", []):
            i = reader.find(each["String"]["sval"], i + 1)
            world.use(self.place(i), "column", world.column_named(oid, each["String"]["sval"]))
        found = list(world.named("proc", "proname", words(node["funcname"]), "and pronargs = 0"))
        i = self.after("EXECUTE") + 1
        self.named(i, "function", [("fn", found[0])] if len(found) == 1 else [])
        if "whenClause" in node:
            events = "{0} new, {0} old"
            self.probe(oid, self.after("WHEN"), events)

    def make_CreatePolicyStmt(self, node):
        oid = self.world.relation(node["table"])
        i = self.after("POLICY")
        self.declare(("policy", self.world.one("select oid from pg_policy where polrelid = %s and polname = %s", oid, node["policy_name"])), i, "policy")
        self.named(self.reader.start(node["table"]), self.world.relation_kind(oid), [("rel", oid)])
        for i, token in enumerate(self.reader.tokens):
            if token.kind in ("USING", "CHECK") and self.reader.tokens[i + 1].kind == OPEN:
                self.probe(oid, i + 1)

    def make_CreateSchemaStmt(self, node):
        if node.get("schemaname"):
            i = self.optional(self.after("SCHEMA"))
            self.declare(("schema", self.world.one("select oid from pg_namespace where nspname = %s", node["schemaname"])), i, "schema")

    def make_type(self, name, i):
        chain = self.reader.chain(i)
        self.declare(("type", next(iter(self.world.named("type", "typname", words(name))), None)), chain[-1], "type")
        if len(chain) > 1:
            self.world.use_schema(self.place(chain[0]), self.reader.tokens[chain[0]].name)

    def make_CreateEnumStmt(self, node):
        self.make_type(node["typeName"], self.after("TYPE_P"))

    def make_CreateDomainStmt(self, node):
        self.make_type(node["domainname"], self.after("DOMAIN_P"))

    def make_CompositeTypeStmt(self, node):
        name = [node["typevar"].get("schemaname"), node["typevar"]["relname"]]
        self.make_type([{"String": {"sval": part}} for part in name if part], self.after("TYPE_P"))
        for each in node.get("coldeflist", []):
            self.world.doubt(self.place(self.reader.start(each["ColumnDef"])), "column", "a field of a type")

    def make_CreateSeqStmt(self, node):
        self.relation_name(node["sequence"], "sequence")

    def make_RenameStmt(self, node):
        reader, world = self.reader, self.world
        last = len(reader.tokens) - 1
        while not reader.tokens[last].is_word or reader.tokens[last].name != node["newname"]:
            last -= 1
        if self.gone:
            kind, keys, name = self.gone[0]
            keys = keys if isinstance(keys, list) else [keys]
            to = next(i for i, token in enumerate(reader.tokens) if token.kind == "TO")
            old = max(i for i, token in enumerate(reader.tokens[:to]) if token.is_word and token.name == name[-1])
            world.use(self.place(old), kind, keys)
        else:
            oid = self.oid(node["relation"])
            kind, keys = self.kinds.get(oid, "table"), [("rel", oid)]
            self.named(reader.start(node["relation"]), kind, keys)
        for key in keys:
            # A constraint without a written name has none until now.
            if world.entities.get(key) or kind == "constraint" and key[1]:
                self.declare(key, last, kind)

    def others(self):
        """What is left: objects by name, types, and calls in expressions that no query has."""
        reader, world = self.reader, self.world
        i = 0
        for kind, key, name in self.gone if self.kind != "RenameStmt" else []:
            if kind == "column":
                i = reader.find(name[-1], reader.find(name[-2], i) + 1)
                world.use(self.place(i), "column", world.column_named(*key))
                table = ("rel", key[0])
                world.owner(self.place(i), table)
                i = reader.find(name[0], 0)
                chain = reader.chain(i)
                world.use(self.place(chain[-2]), world.relation_kind(key[0]) if key[0] else "table", [table])
                if len(chain) > 2:
                    world.use_schema(self.place(chain[0]), name[0])
            elif kind in ON_TABLE:
                i = reader.find(name[-1], i + 1)
                use = world.removed if self.kind == "DropStmt" else world.use
                use(self.place(i), ON_TABLE[kind][0], [key])
                i = reader.find(name[0], i + 1)
                table = {"relname": name[-2], "schemaname": name[-3] if len(name) > 2 else None}
                oid = world.relation(table)
                self.named(i, world.relation_kind(oid) if oid else "table", [("rel", oid)])
            else:
                i = reader.find(name[0], i + 1)
                self.named(i, kind, [key])
                last = reader.chain(i)[-1] + 1
                named = {node.get("name") for _, node in raw_nodes(self.raw, {"FunctionParameter"})}
                if kind == "function" and last < len(reader.tokens) and reader.tokens[last].kind == OPEN:
                    for word in range(last, reader.closing(last)):
                        parameter = world.named_parameter(key[1], reader.tokens[word].name)
                        if parameter and reader.tokens[word].name in named:
                            world.use(self.place(word), "parameter", parameter)
        reader.types(self.raw)
        for _, node in raw_nodes(self.raw, {"FuncCall"}):
            chain = reader.chain(reader.start(node))
            if self.place(chain[-1]) not in world.sites:
                found = list(world.named("proc", "proname", words(node["funcname"])))
                if len(found) == 1:
                    self.named(chain[0], "function", [("fn", found[0])])
                elif not any(("fn", oid) in world.entities for oid in found):
                    self.named(chain[0], "function", [])
        # Names of roles, languages, settings and extensions: nothing in the project declares them.
        if self.kind not in QUERIES | {"ViewStmt", "CreateTableAsStmt"}:
            for i, token in enumerate(reader.tokens):
                previous = reader.tokens[i - 1].kind if i else ""
                if token.kind == "IDENT" and self.place(i) not in world.sites:
                    if previous in ("LANGUAGE", "EXTENSION", "ROLE", "USER", "TO", "USING", "OWNER", "SET", "ASCII_61") or self.kind in (
                        "GrantStmt", "VariableSetStmt", "CreateRoleStmt", "AlterRoleStmt", "CreateExtensionStmt", "AlterDefaultPrivilegesStmt", "GrantRoleStmt",
                    ):
                        world.use(self.place(i), "setting", [])
