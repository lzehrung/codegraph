"""The body of a function or a DO block: which statement of it each tree of PostgreSQL belongs to, and its variables."""
import re

from pglast import Error as ParseError

from ddl import Statement
from reader import Reader, raw_expression, raw_statements
from trees import inner, parse

SQL_VERBS = {"SELECT", "INSERT", "UPDATE", "DELETE_P", "WITH", "MERGE"}
BREAKS = {"ASCII_59", "THEN", "ELSE", "BEGIN_P", "LOOP", "DECLARE"}


class Body(Reader):
    """A text in which names of variables have a meaning."""

    def __init__(self, world, index, base, text, function, relations):
        super().__init__(world, index, base, text)
        self.function, self.relations = function, relations
        self.variables = {name: [place] for name, place in world.parameters.get(function, {}).items()}
        self.rows, self.covered = {}, []

    def declarations(self):
        """`name type` between DECLARE and BEGIN, and the types that repeat a table or a column."""
        inside, first = False, False
        for i, token in enumerate(self.tokens):
            if token.kind in ("DECLARE", "BEGIN_P"):
                inside = first = token.kind == "DECLARE"
            elif inside and first and token.is_word:
                self.world.declare(self.local(i), self.place(i), "variable", token.name)
                self.variables.setdefault(token.name, []).append(self.place(i))
                self.variable_type(token.name, i + 1)
                first = False
            elif token.kind == "ASCII_59":
                first = inside

    def variable_type(self, name, i):
        i += self.tokens[i].kind == "CONSTANT"
        words = self.chain(i)
        parts = [self.tokens[word].name for word in words]
        behind = self.tokens[words[-1] + 1 : words[-1] + 3]
        world = self.world
        if len(behind) == 2 and behind[0].kind == "ASCII_37" and behind[1].name in ("type", "rowtype"):
            is_row = behind[1].name == "rowtype"
            table = parts if is_row else parts[:-1]
            relation = table and world.relation({"relname": table[-1], "schemaname": table[-2] if len(table) > 1 else None})
            if not relation:
                return
            at = len(table) - 1
            world.use(self.place(words[at]), world.relation_kind(relation), [("rel", relation)])
            if at:
                world.use_schema(self.place(words[0]), parts[0])
            if is_row:
                self.rows[name] = relation
            else:
                world.use(self.place(words[-1]), "column", world.column_named(relation, parts[-1]))
        elif self.tokens[words[0]].kind == "IDENT":
            world.type_use(self, words)

    def name(self, reader, words, text):
        """A name that PostgreSQL has read as a variable."""
        world, first = self.world, text[0]
        if (first.startswith("tg_") or first == "found") and first not in self.variables:
            return world.use(reader.place(words[0]), "variable", [], "a variable of PL/pgSQL")
        if first in ("new", "old") and first not in self.variables:
            world.use(reader.place(words[0]), "variable", [], "the row of a trigger")
            if len(text) > 1:
                self.field(reader.place(words[1]), self.relations[0] if len(self.relations) == 1 else None, text[1])
            return
        if first not in self.variables and len(text) > 1 and text[1] in self.variables:
            world.use(reader.place(words[0]), "function", [("fn", self.function)])
            words, text = words[1:], text[1:]
            first = text[0]
        places = self.variables.get(first, [])
        if len(places) != 1:
            return world.doubt(reader.place(words[0]), "variable", "several variables have this name" if places else "no declared variable")
        world.use(reader.place(words[0]), world.sites[places[0]]["kind"], [("local", places[0])])
        if len(text) > 1:
            self.field(reader.place(words[1]), self.rows.get(first), text[1])

    def field(self, place, relation, name):
        if relation:
            self.world.use(place, "column", self.world.column_named(relation, name))
        else:
            self.world.doubt(place, "column", "a field of a row whose table nobody has written")

    def leftovers(self):
        """Names outside of the expressions that PostgreSQL analyzes: `INTO total`, `total := 1`, `NEW.total := 1`."""
        verb, start, is_target = None, True, False
        for i, token in enumerate(self.tokens):
            if token.kind == "INTO":
                is_target = self.tokens[i - 1].kind not in ("INSERT", "MERGE")
            elif not token.is_word and token.kind not in ("ASCII_44", "ASCII_46") or token.kind in SQL_VERBS | {"FROM"}:
                is_target = False
            if start:
                verb, start = token.kind, False
            if token.kind in BREAKS:
                start = True
            is_name = token.kind == "IDENT" or token.name in ("new", "old") or token.is_word and token.name in self.variables
            if not is_name or self.place(i) in self.world.sites:
                continue
            if self.tokens[i - 1].kind == "ASCII_46":
                continue
            covered = any(first <= token.start < last for first, last in self.covered)
            if (covered or is_target or verb not in SQL_VERBS) and (token.name in self.variables or token.name in ("new", "old") or token.name.startswith("tg_")):
                words = self.chain(i)
                self.name(self, words, [self.tokens[word].name for word in words])


def positions(body, source):
    """Where a text stands in the body. PostgreSQL has put spaces in place of INTO and its targets."""
    for token in body.tokens:
        end = token.start + len(source)
        if end > len(body.text) or any(first < end and token.start < last for first, last in body.covered):
            continue
        if re.match(r"\w\w", body.text[end - 1 : end + 1]):
            # `v_prefix` does not stand in `v_prefix_lower`.
            continue
        written = body.text[token.start : end]
        if written == source or all(own == other or own == " " for own, other in zip(source, written)):
            yield token.start


def raw_of(source):
    try:
        return raw_statements(source)[0]
    except (ParseError, IndexError):
        pass
    try:
        return raw_expression(source)
    except ParseError:
        target = re.match(r"[\w.\"\[\]\s]+?:?=", source)
        return raw_expression(" " * target.end() + source[target.end() :]) if target else None


def read_body(world, function, index, base, text, language, trees, relations):
    try:
        body = Body(world, index, base, text, function, relations)
    except ParseError as error:
        return world.fail((index, base), len(text), str(error))
    if language == "sql":
        body.body = body
        found = [tree for source, tree in trees if source == text]
        for raw, tree in zip(raw_statements(text), found):
            body.declare_locals(raw)
            body.query(parse(tree), raw)
        return None
    body.declarations()
    # The longest texts look for their places first, because a short one can stand in them as well.
    placed = []
    for source, tree in sorted(set(trees), key=lambda each: (-len(each[0]), each[0], each[1])):
        for start in list(positions(body, source)):
            body.covered.append((start, start + len(source)))
            placed.append((start, source, tree))
    for start, source, tree in sorted(placed):
        try:
            raw = raw_of(source)
        except ParseError:
            continue
        query = parse(tree)
        if raw and query["commandType"] != 6:
            part = Reader(world, index, base + start, source)
            part.body = body
            part.declare_locals(raw)
            part.query(query, raw)
        elif raw and function is None:
            statement = Statement(world, index, base + start, source, False, "")
            statement.read()
            statement.ran(query)
    body.leftovers()
    return None
