"""Reads the trees that PostgreSQL has analyzed, and says which declaration each part of them means."""
import re

TOKEN = re.compile(r"[(){}]|(?:\\.|[^\s(){}\\])+", re.S)
RELATION, SUBQUERY, JOIN, FUNCTION, VALUES, CTE = 0, 1, 2, 3, 5, 6


def parse(text):
    """The text of a node as dictionaries and lists."""
    tokens = TOKEN.findall(text)
    position = 0

    def value():
        nonlocal position
        token = tokens[position]
        position += 1
        if token == "{":
            node = {"": tokens[position]}
            position += 1
            while tokens[position] != "}":
                field = tokens[position][1:]
                position += 1
                items = []
                while tokens[position] != "}" and not (tokens[position][0] == ":" and len(tokens[position]) > 1):
                    items.append(value())
                node[field] = items[0] if len(items) == 1 else items
            position += 1
            return node
        if token == "(":
            items = []
            while tokens[position] != ")":
                items.append(value())
            position += 1
            return items[1:] if items and items[0] in ("i", "o", "b") else items
        if token == "<>":
            return None
        if re.fullmatch(r"-?\d+", token):
            return int(token)
        return re.sub(r"\\(.)", r"\1", token.strip('"'), flags=re.S)

    return value()


def within(node, skip=()):
    """The nodes of one query, without those of the queries in it."""
    if isinstance(node, list):
        for item in node:
            yield from within(item, skip)
    elif isinstance(node, dict):
        yield node
        for field, item in node.items():
            if field not in skip and isinstance(item, (dict, list)) and not (isinstance(item, dict) and item[""] == "QUERY"):
                yield from within(item, skip)


def inner(node):
    """Of `{"Kind": {...}}`, the kind and the fields."""
    return next(iter(node.items())) if node else (None, {})


def raw_nodes(node, kinds):
    """All nodes of some kinds in a raw tree, in the order of the text."""
    if isinstance(node, list):
        for item in node:
            yield from raw_nodes(item, kinds)
    elif isinstance(node, dict):
        for key, item in node.items():
            if key in kinds and isinstance(item, dict):
                yield key, item
            yield from raw_nodes(item, kinds)


def from_items(node):
    """The tables of a FROM list. `None` stands for a join with its fields."""
    kind, fields = inner(node)
    if kind == "JoinExpr":
        yield from from_items(fields.get("larg"))
        yield from from_items(fields.get("rarg"))
        yield "JoinExpr", fields
    elif kind:
        yield kind, fields


class Level:
    """One query, with what was written for it."""

    def __init__(self, reader, query, raw, up=None):
        self.reader, self.query, self.raw, self.up = reader, query, raw, up
        self.queries, self.ctes, self.items = {}, {}, {}
        self.rtable = query["rtable"] or []
        written = {cte["CommonTableExpr"]["ctename"]: cte["CommonTableExpr"] for cte in raw.get("withClause", {}).get("ctes", [])}
        for cte in query["cteList"] or []:
            node = written[cte["ctename"]]
            self.ctes[cte["ctename"]] = (Level(reader, cte["ctequery"], inner(node["ctequery"])[1], self), node)
        if raw.get("op", "SETOP_NONE") != "SETOP_NONE":
            subqueries = [i for i, entry in enumerate(self.rtable) if entry["rtekind"] == SUBQUERY]
            for i, leaf in zip(subqueries, self.leaves(raw)):
                self.queries[i] = Level(reader, self.rtable[i]["subquery"], leaf, self)
        else:
            self.pair()
        self.sublinks()
        reader.levels.append(self)

    @staticmethod
    def leaves(raw):
        if raw.get("op", "SETOP_NONE") == "SETOP_NONE":
            return [raw]
        return Level.leaves(raw["larg"]) + Level.leaves(raw["rarg"])

    def pair(self):
        """The written item of each table of this query. A name stands for one table only."""
        raw = self.raw
        written = [item for each in raw.get("fromClause", []) + raw.get("usingClause", []) for item in from_items(each)]
        if "relation" in raw:
            written.insert(0, ("RangeVar", raw["relation"]))
        by_name = {}
        for kind, item in written:
            alias = item.get("alias", {}).get("aliasname")
            name = alias or item.get("relname")
            if kind == "RangeFunction" and not alias:
                name = self.reader.function_name(item)
            if kind != "JoinExpr" or alias:
                by_name.setdefault(name, (kind, item))
        for i, entry in enumerate(self.rtable):
            name = entry["eref"]["aliasname"]
            if entry["rtekind"] == SUBQUERY and "selectStmt" in raw and name == "*SELECT*":
                self.queries[i] = Level(self.reader, entry["subquery"], inner(raw["selectStmt"])[1], self)
            elif name in by_name:
                kind, item = self.items[i] = by_name[name]
                if entry["rtekind"] == SUBQUERY and kind == "RangeSubselect":
                    self.queries[i] = Level(self.reader, entry["subquery"], inner(item["subquery"])[1], self)

    def nodes(self):
        for field, item in self.query.items():
            if field == "rtable":
                for entry in self.rtable:
                    yield from within([entry.get("functions"), entry.get("values_lists")])
            elif field != "cteList" and isinstance(item, (dict, list)):
                yield from within(item, ("exclRelTlist",))

    def sublinks(self):
        for node in self.nodes():
            if node[""] == "SUBLINK":
                raw = self.reader.raw_sublinks.get(node["location"])
                if raw:
                    Level(self.reader, node["subselect"], inner(raw["subselect"])[1], self)

    def above(self, count):
        level = self
        for _ in range(count):
            level = level.up
        return level

    def variable(self, var):
        """What a column of a query means: the keys of columns and of written names."""
        level = self.above(var["varlevelsup"])
        return level.column(var["varno"] - 1, var["varattno"])

    def column(self, i, number):
        reader, entry = self.reader, self.rtable[i]
        kind, item = self.items.get(i, (None, {}))
        named = item.get("alias", {}).get("colnames", [])
        if 0 < number <= len(named):
            return [reader.local(reader.column_names(kind, item)[number - 1])]
        if number <= 0:
            return []
        if entry["rtekind"] == RELATION:
            return reader.world.column(entry["relid"], number)
        if entry["rtekind"] == SUBQUERY:
            return self.queries[i].output(number) if i in self.queries else []
        if entry["rtekind"] == JOIN:
            return self.expression(entry["joinaliasvars"][number - 1])
        if entry["rtekind"] == FUNCTION:
            call = entry["functions"][0]["funcexpr"]
            return reader.world.result_column(call.get("funcid"), number) if call[""] == "FUNCEXPR" else []
        if entry["rtekind"] == CTE:
            level = self.above(entry["ctelevelsup"])
            if entry["ctename"] not in level.ctes:
                return []
            child, node = level.ctes[entry["ctename"]]
            names = node.get("aliascolnames", [])
            return [reader.local(reader.cte_columns(node)[number - 1])] if number <= len(names) else child.output(number)
        return []

    def expression(self, node):
        """What gives an expression its name, if nobody has written one."""
        while node:
            if node[""] == "VAR":
                return self.variable(node)
            if node[""] == "FUNCEXPR" and node["funcformat"] == 0:
                return [("fn", node["funcid"])]
            if node[""] == "FUNCEXPR":
                node = node["args"][0]
            elif node[""] in ("RELABELTYPE", "COERCEVIAIO", "ARRAYCOERCEEXPR", "COERCETODOMAIN"):
                node = node["arg"]
            else:
                return []
        return []

    def targets(self):
        """Each column that this query gives, with what was written for it."""
        raw = self.raw.get("targetList", [])
        entries = self.query["targetList"] or []
        if self.query["commandType"] != 1:
            raw = self.raw.get("returningList", [])
            entries = self.query["returningList"] or []
        i, result = 0, []
        for entry in entries:
            if entry["resjunk"] == "true" or i >= len(raw):
                continue
            node = raw[i]["ResTarget"]
            star = node["val"].get("ColumnRef", {}).get("fields", [{}])[-1].get("A_Star") is not None
            result.append((entry, None if star else node))
            if star:
                # The next column comes from the same star if it has the same place.
                following = entries[len(result)] if len(result) < len(entries) else None
                if following and following["expr"].get("location") == entry["expr"].get("location"):
                    continue
            i += 1
        return result

    def output(self, number):
        if self.raw.get("op", "SETOP_NONE") != "SETOP_NONE":
            return self.queries[min(self.queries)].output(number)
        found = self.targets()
        if number > len(found):
            return []
        entry, node = found[number - 1]
        if node and node.get("name"):
            return [self.reader.local(self.reader.output_name(node))]
        return self.expression(entry["expr"])

    def only_column(self, var, field):
        """`unnest(xs) AS x`: the alias names the one column as well."""
        i = (var.get("varnosyn") or var["varno"]) - 1
        kind, item = self.items.get(i, (None, {}))
        alias = item.get("alias", {})
        is_named = self.rtable[i]["rtekind"] == FUNCTION and kind == "RangeFunction" and not alias.get("colnames")
        if is_named and alias.get("aliasname") == field.get("String", {}).get("sval") and not self.column(i, var["varattno"]):
            return self.item_key(i)
        return None

    def item_key(self, i):
        """What a qualifier in front of a column names: a written alias, a table, or a CTE."""
        kind, item = self.items.get(i, (None, {}))
        entry = self.rtable[i]
        if item.get("alias", {}).get("aliasname"):
            if "given" in item:
                return "variable", []
            return "alias", [self.reader.local(self.reader.alias(kind, item))]
        if entry["rtekind"] == CTE:
            level = self.above(entry["ctelevelsup"])
            node = level.ctes.get(entry["ctename"], (None, None))[1]
            return "cte", [self.reader.local(self.reader.start(node))] if node else []
        if entry["rtekind"] == RELATION and item:
            return self.reader.world.relation_kind(entry["relid"]), [("rel", entry["relid"])]
        if entry["rtekind"] == FUNCTION and item:
            call = entry["functions"][0]["funcexpr"]
            return "function", [("fn", call.get("funcid"))]
        return "variable", []
