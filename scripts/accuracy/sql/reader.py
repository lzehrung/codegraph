"""One text that PostgreSQL parses as a whole: a statement, the body of a function, or an expression in it."""
import json

from pglast.parser import parse_sql_json, scan

from trees import Level, inner, raw_nodes, within

# What ends an item of a SELECT list outside of brackets.
CLAUSES = {"FROM", "WHERE", "GROUP_P", "HAVING", "WINDOW", "UNION", "INTERSECT", "EXCEPT", "ORDER", "LIMIT", "OFFSET"}
CLAUSES |= {"FETCH", "FOR", "INTO", "WITH", "ASCII_44", "ASCII_59", "RETURNING"}
OPEN, CLOSE, DOT = "ASCII_40", "ASCII_41", "ASCII_46"
COMMENTS = {"SQL_COMMENT", "C_COMMENT"}


class Token:
    __slots__ = ("start", "end", "kind", "name", "is_word")

    def __init__(self, text, token):
        self.start, self.end, self.kind = token.start, token.end + 1, token.name
        raw = text[self.start : self.end]
        self.is_word = token.name == "IDENT" or token.kind != "NO_KEYWORD"
        self.name = raw[1:-1].replace('""', '"') if raw.startswith('"') else raw.lower()


def tokens_of(text):
    return [Token(text, token) for token in scan(text) if token.name not in COMMENTS]


class Reader:
    """`base` is the offset of the text in its file."""

    body = None

    def __init__(self, world, index, base, text):
        self.world, self.index, self.base, self.text = world, index, base, text
        self.tokens = tokens_of(text)
        self.at = {token.start: i for i, token in enumerate(self.tokens)}
        self.levels, self.raw_sublinks = [], {}

    # Places in the text.
    def place(self, i):
        return (self.index, self.base + self.tokens[i].start)

    def local(self, i):
        return ("local", self.place(i))

    def start(self, node):
        return self.at[node.get("location", 0)]

    def find(self, name, i):
        """The next word `name` from token `i` on."""
        while self.tokens[i].name != name or not self.tokens[i].is_word:
            i += 1
        return i

    def seek(self, kind, i):
        while self.tokens[i].kind != kind:
            i += 1
        return i

    def closing(self, i):
        """The bracket that closes the one at `i`."""
        depth = 0
        while True:
            depth += {OPEN: 1, CLOSE: -1}.get(self.tokens[i].kind, 0)
            if not depth:
                return i
            i += 1

    def chain(self, i):
        """The words of `a.b.c` from token `i` on."""
        words = [i]
        while i + 2 < len(self.tokens) and self.tokens[i + 1].kind == DOT and self.tokens[i + 2].is_word:
            i += 2
            words.append(i)
        return words

    def listed(self, i, count):
        """The first word of each item in the brackets that open at or behind token `i`."""
        i = self.seek(OPEN, i)
        words, depth = [i + 1], 0
        while len(words) < count:
            i += 1
            depth += {OPEN: 1, CLOSE: -1}.get(self.tokens[i].kind, 0)
            if self.tokens[i].kind == "ASCII_44" and not depth:
                words.append(i + 1)
        return words

    def output_name(self, node):
        i, depth = self.start(node), 0
        while i < len(self.tokens):
            kind = self.tokens[i].kind
            if not depth and (kind == CLOSE or kind in CLAUSES and self.tokens[i - 1].kind != "DISTINCT"):
                break
            depth += {OPEN: 1, CLOSE: -1}.get(kind, 0)
            i += 1
        return i - 1

    def behind(self, kind, item):
        """The token behind a table of a FROM list, where its alias can stand."""
        if kind == "RangeVar":
            i = self.chain(self.start(item))[-1] + 1
            return i + 1 if self.tokens[i].name == "*" else i
        if kind == "RangeFunction":
            call = next(raw_nodes(item["functions"], {"FuncCall"}))[1]
            i = self.closing(self.seek(OPEN, self.start(call))) + 1
            return i + 2 if self.tokens[i].kind == "WITH_LA" else i
        places = [node["location"] for node in self.with_location(item)]
        i = self.at.get(min(places), 0)
        while self.tokens[i].kind != OPEN or self.closing(i) + 1 >= len(self.tokens) or not self.is_alias(i, item):
            i -= 1
        return self.closing(i) + 1

    def is_alias(self, i, item):
        i = self.closing(i) + 1
        i += self.tokens[i].kind == "AS"
        return i < len(self.tokens) and self.tokens[i].name == item["alias"]["aliasname"]

    @staticmethod
    def with_location(node):
        if isinstance(node, list):
            for item in node:
                yield from Reader.with_location(item)
        elif isinstance(node, dict):
            if "location" in node:
                yield node
            for item in node.values():
                yield from Reader.with_location(item)

    def alias(self, kind, item):
        i = self.behind(kind, item)
        return i + (self.tokens[i].kind == "AS")

    def column_names(self, kind, item):
        return self.listed(self.alias(kind, item), len(item["alias"]["colnames"]))

    def cte_columns(self, node):
        return self.listed(self.start(node), len(node.get("aliascolnames", [])))

    def function_name(self, item):
        call = next(raw_nodes(item["functions"], {"FuncCall"}), (None, None))[1]
        return call["funcname"][-1]["String"]["sval"] if call else None

    # What is written, before anybody says what it means.
    def declare_locals(self, raw):
        world = self.world
        for i, token in enumerate(self.tokens):
            if token.kind == "COLLATE":
                world.use(self.place(self.chain(i + 1)[-1]), "setting", [])
        for kind, node in raw_nodes(raw, {"SelectStmt", "larg", "rarg", "InsertStmt", "UpdateStmt", "DeleteStmt", "MergeStmt"}):
            named = node.get("returningList", []) if kind in ("InsertStmt", "UpdateStmt", "DeleteStmt") else node.get("targetList", [])
            for each in named:
                target = each.get("ResTarget", {})
                if target.get("name") and "val" in target:
                    self.local_name(self.output_name(target), "output")
        for kind, node in raw_nodes(raw, {"RangeVar", "RangeSubselect", "RangeFunction", "relation", "CommonTableExpr"}):
            if kind == "CommonTableExpr":
                self.local_name(self.start(node), "cte")
                for i in self.cte_columns(node) if node.get("aliascolnames") else []:
                    self.local_name(i, "output")
            elif node.get("alias", {}).get("aliasname"):
                kind = "RangeVar" if kind == "relation" else kind
                self.local_name(self.alias(kind, node), "alias")
                for i in self.column_names(kind, node) if node["alias"].get("colnames") else []:
                    self.local_name(i, "output")

    def local_name(self, i, kind):
        self.world.declare(self.local(i), self.place(i), kind, self.tokens[i].name)

    def query(self, tree, raw):
        """Explains one statement with the tree that PostgreSQL made of it."""
        raw = inner(raw)[1]
        self.raw_sublinks.update((node.get("location", 0), node) for _, node in raw_nodes(raw, {"SubLink"}))
        first = len(self.levels)
        top = Level(self, tree, raw)
        levels = self.levels[first:]
        columns = {node.get("location", 0): node["fields"] for _, node in raw_nodes(raw, {"ColumnRef"})}
        calls = {node.get("location", 0): node for _, node in raw_nodes(raw, {"FuncCall"})}
        # The parser writes some of them itself, and those have no place.
        columns.pop(-1, None)
        calls.pop(-1, None)
        known = {}
        for level in levels:
            for node in level.nodes():
                place = node.get("location", -1)
                if node[""] == "VAR" and place in columns:
                    fields = columns.pop(place)
                    self.variable(level, node, fields)
                    known[(id(level), self.text_of(fields))] = self.variable_keys(level, node)
                elif node[""] == "PARAM" and place in columns:
                    self.parameter(place, columns.pop(place))
                elif node[""] in ("FUNCEXPR", "AGGREF", "WINDOWFUNC") and place in calls:
                    self.call(calls.pop(place), node.get("funcid") or node.get("aggfnoid") or node.get("winfnoid"))
        self.types(raw)
        for level in levels:
            self.tables(level)
            self.lists(level)
        for place, fields in list(columns.items()):
            self.sorted_name(levels, place, fields, known)
        return top

    def types(self, raw):
        for _, node in raw_nodes(raw, {"TypeName", "typeName", "argType", "returnType"}):
            if node.get("location", -1) >= 0 and "names" in node and not node.get("pct_type"):
                chain = self.chain(self.start(node))
                if self.place(chain[-1]) not in self.world.sites:
                    self.world.type_use(self, chain)

    @staticmethod
    def text_of(fields):
        return tuple(field.get("String", {}).get("sval", "*") for field in fields)

    def variable(self, level, var, fields):
        words = self.chain(self.at[var["location"]])
        count = len(fields)
        is_star = "A_Star" in fields[-1]
        whole = var["varattno"] == 0
        keys = [] if whole else level.variable(var)
        if not is_star and not whole:
            kind, named = level.above(var["varlevelsup"]).only_column(var, fields[-1]) or ("column", keys)
            self.world.use(self.place(words[count - 1]), kind, named)
            entry = level.above(var["varlevelsup"]).rtable[(var.get("varnosyn") or var["varno"]) - 1]
            if entry["rtekind"] == 0:
                self.world.owner(self.place(words[count - 1]), ("rel", entry["relid"]))
        qualifier = count - 1 if whole and not is_star else count - 2
        if qualifier >= 0:
            origin = level.above(var["varlevelsup"])
            i = var.get("varnosyn") or var["varno"]
            kind, named = origin.item_key(i - 1)
            place = self.place(words[qualifier])
            self.world.use(place, kind, named)
            entry = origin.rtable[i - 1]
            if entry["rtekind"] == 0 and kind == "alias" and named:
                self.world.owner(place, ("rel", entry["relid"]))
                self.world.owner(named[0][1], ("rel", entry["relid"]))
            if qualifier == 1:
                self.world.use_schema(self.place(words[0]), self.tokens[words[0]].name)

    @staticmethod
    def variable_keys(level, var):
        """What a column and the name in front of it mean, and the table of both."""
        origin, i = level.above(var["varlevelsup"]), (var.get("varnosyn") or var["varno"]) - 1
        kind, named = origin.item_key(i)
        entry = origin.rtable[i]
        return kind, named, level.variable(var), ("rel", entry["relid"]) if entry["rtekind"] == 0 else None

    def parameter(self, place, fields):
        if self.body:
            self.body.name(self, self.chain(self.at[place]), self.text_of(fields))

    def call(self, node, function):
        words = self.chain(self.start(node))
        self.world.use(self.place(words[-1]), "function", [("fn", function)])
        if len(words) > 1:
            self.world.use_schema(self.place(words[0]), self.tokens[words[0]].name)
        for _, named in raw_nodes(node.get("args", []), {"NamedArgExpr"}):
            i = self.start(named)
            if self.tokens[i].name == named["name"]:
                self.world.use(self.place(i), "parameter", self.world.named_parameter(function, named["name"]))

    def tables(self, level):
        """The tables of a FROM list, as PostgreSQL has found them."""
        for i, (kind, item) in level.items.items():
            entry = level.rtable[i]
            if kind != "RangeVar" or "given" in item:
                continue
            words = self.chain(self.start(item))
            place = self.place(words[-1])
            if entry["rtekind"] == 0:
                self.world.use(place, self.world.relation_kind(entry["relid"]), [("rel", entry["relid"])])
                if item.get("alias"):
                    self.world.owner(self.place(self.alias(kind, item)), ("rel", entry["relid"]))
            elif entry["rtekind"] == 6:
                node = level.above(entry["ctelevelsup"]).ctes.get(entry["ctename"], (None, None))[1]
                self.world.use(place, "cte", [self.local(self.start(node))] if node else [])
            if len(words) > 1:
                self.world.use_schema(self.place(words[0]), self.tokens[words[0]].name)

    def lists(self, level):
        """Column names that have no expression of their own: INSERT (a), SET a, USING (a), ON CONFLICT (a)."""
        raw, world = level.raw, self.world
        target = level.rtable[level.query["resultRelation"] - 1]["relid"] if level.query["resultRelation"] else None
        if target:
            sets = raw.get("cols", []) + (raw.get("targetList", []) if level.query["commandType"] == 2 else [])
            conflict = raw.get("onConflictClause", {})
            for each in sets + conflict.get("targetList", []):
                node = each["ResTarget"]
                world.use(self.place(self.start(node)), "column", world.column_named(target, node["name"]))
            inferred = conflict.get("infer", {})
            if inferred.get("indexElems"):
                i = self.start(inferred)
                for word, element in zip(self.listed(i, len(inferred["indexElems"])), inferred["indexElems"]):
                    if element["IndexElem"].get("name"):
                        name = element["IndexElem"]["name"]
                        world.use(self.place(word), "column", world.column_named(target, name))
            if inferred.get("conname"):
                word = self.find(inferred["conname"], self.start(inferred))
                world.use(self.place(word), "constraint", [world.constraint(target, inferred["conname"])])
        joins = [node for node in within(level.query["jointree"]) if node[""] == "JOINEXPR"]
        for node in joins:
            names = node.get("usingClause")
            if not names:
                continue
            equal = [each["args"] for each in within(node["quals"]) if each[""] == "OPEXPR"]
            written = next(
                each
                for _, each in raw_nodes(raw.get("fromClause", []), {"JoinExpr"})
                if [name["String"]["sval"] for name in each.get("usingClause", [])] == names and not each.get("seen")
            )
            written["seen"] = True
            right = list(self.with_location(written["rarg"]))
            i = max(self.at.get(each["location"], 0) for each in right) if right else 0
            i = self.seek("USING", i)
            for word, pair in zip(self.listed(i, len(names)), equal):
                world.use(self.place(word), "column", [key for side in pair for key in level.expression(side)])

    def sorted_name(self, levels, place, fields, known):
        """A name in ORDER BY or GROUP BY that stands for a column of the SELECT list, or repeats one."""
        text = self.text_of(fields)
        words = self.chain(self.at[place])
        clauses = ("sortClause", "groupClause", "distinctClause")
        # The query whose clause it stands in: another one can have the same name for another table.
        own = [level for level in levels if any(node.get("location", 0) == place for _, node in raw_nodes([level.raw.get(clause) for clause in clauses], {"ColumnRef"}))]
        text_here = (id(own[0]) if own else None, text)
        for level in levels:
            for clause in clauses:
                for i, item in enumerate(level.raw.get(clause, [])):
                    node = item.get("SortBy", {}).get("node", item).get("ColumnRef")
                    if not node or node.get("location", 0) != place or i >= len(level.query[clause] or []):
                        continue
                    number = level.query[clause][i]["tleSortGroupRef"]
                    entry, written = next((each for each in level.targets() if each[0]["ressortgroupref"] == number), (None, None))
                    if not entry:
                        continue
                    if len(text) == 1 and entry["resname"] == text[0]:
                        return self.world.use(self.place(words[0]), "column", level.output(entry["resno"]))
                    if entry["expr"][""] == "VAR" and not (written and written.get("name")):
                        known.setdefault((id(level), text), self.variable_keys(level, entry["expr"]))
        if text_here in known:
            kind, named, keys, table = known[text_here]
            places = [self.place(words[len(text) - 1])] if text[-1] != "*" else []
            if places:
                self.world.use(places[0], "column", keys)
            if named is not None and len(text) > 1:
                places.append(self.place(words[len(text) - 2]))
                self.world.use(places[-1], kind, named)
            for each in places if table else []:
                self.world.owner(each, table)


def raw_statements(text):
    return [each["stmt"] for each in json.loads(parse_sql_json(text)).get("stmts", [])]


def moved(node, by):
    """A tree with its places as they are in the file, without `by` characters in front."""
    for each in Reader.with_location(node):
        each["location"] -= by if each["location"] >= 0 else 0
    return node


def raw_expression(text):
    return moved(raw_statements("SELECT " + text)[0], len("SELECT "))
