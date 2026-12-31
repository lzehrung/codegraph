"""SQLite as the judge. Its own RENAME shows every place that means a column or a table. For names that only one
statement knows, a changed spelling shows it: the statement still means the same if every use of the name follows."""
import re
import sqlite3

from world import World, code_start

TOKEN = re.compile(
    r"(?P<space>\s+|--[^\n]*|/\*.*?\*/)|(?P<text>[xX]?'(?:[^']|'')*')|(?P<mark>\d[\w.]*|[?:@$]\w+)"
    r"|(?P<word>\"(?:[^\"]|\"\")*\"|`[^`]*`|\[[^\]]*\]|[^\W\d][\w$]*)|(?P<other>.)",
    re.S,
)
KEYWORDS = set(
    "abort action add after all alter always analyze and as asc attach autoincrement before begin between by cascade case cast check"
    " collate column commit conflict constraint create cross current current_date current_time current_timestamp database default"
    " deferrable deferred delete desc detach distinct do drop each else end escape except exclude exclusive exists explain fail filter"
    " first following for foreign from full generated glob group groups having if ignore immediate in index indexed initially inner"
    " insert instead intersect into is isnull join key last left like limit match materialized natural no not nothing notnull null nulls"
    " of offset on or order others outer over partition plan pragma preceding primary query raise range recursive references regexp"
    " reindex release rename replace restrict returning right rollback row rows savepoint select set table temp temporary then ties to"
    " transaction trigger unbounded union unique update using vacuum values view virtual when where window with without true false".split()
)
FRESH = "judge_fresh_name"


class Token:
    __slots__ = ("start", "end", "name", "is_word", "is_quoted", "depth")

    def __init__(self, match, depth):
        self.start, self.end, self.depth = match.start(), match.end(), depth
        raw = match[0]
        self.is_quoted = match.lastgroup == "word" and raw[0] in '"`['
        self.name = (raw[1:-1] if self.is_quoted else raw).lower()
        self.is_word = match.lastgroup == "word" and (self.is_quoted or self.name not in KEYWORDS)


def tokens_of(text):
    tokens, depth = [], 0
    for match in TOKEN.finditer(text):
        if match.lastgroup == "space":
            continue
        depth -= match[0] == ")"
        tokens.append(Token(match, depth))
        depth += match[0] == "("
    return tokens


def changed(text, tokens, places):
    """The text with a new spelling of some names."""
    for i in sorted(places, reverse=True):
        text = text[: tokens[i].start] + FRESH + text[tokens[i].end :]
    return text


class Sqlite(World):
    def __init__(self, project):
        super().__init__(project)
        self.plain = [self.readable(text) for text in self.texts]
        self.objects, self.columns, self.functions, self.made = {}, {}, set(), 0
        self.db = sqlite3.connect(":memory:", isolation_level=None)
        self.db.execute("pragma foreign_keys = off")
        for statement in project.get("boot", []):
            self.db.execute(statement)
        self.load()

    def readable(self, text):
        for pattern in self.project.get("parameters", []):
            text = re.sub(pattern, lambda m: (m[1].rjust(m.end() - m.start()) if m.lastindex else "0".ljust(len(m[0]))), text)
        return text

    def tokens(self, index):
        return [
            (token.start, self.texts[index][token.start : token.end].strip('"`[]'))
            for token in tokens_of(self.plain[index])
            if token.is_word or (index, token.start) in self.sites
        ]

    def catalog(self):
        rows = self.db.execute("select type, name, tbl_name, sql from sqlite_master where sql is not null").fetchall()
        return [" | ".join([*row[:3], *(token.name for token in tokens_of(row[3]))]) for row in rows]

    def hidden_texts(self):
        return ()

    def load(self):
        for index, group in self.in_order():
            text, start = self.plain[index], 0
            for token in tokens_of(text) + [None]:
                end = token.end if token else len(text)
                if token is None or token.name == ";" and sqlite3.complete_statement(text[start:end]):
                    start += code_start(text[start:end])
                    if text[start:end].strip(" \n\t;"):
                        Statement(self, index, start, text[start:end], group.get("prepare", False)).run()
                    start = end

    def attempt(self, db, text):
        """Runs a statement. A function that the application adds to SQLite gets a stand-in."""
        while True:
            try:
                return db.execute(text), None
            except (sqlite3.Error, sqlite3.Warning) as error:
                missing = re.fullmatch(r"no such function: (\w+)", str(error))
                if not missing or missing[1] in self.functions and db is self.db:
                    return None, str(error)
                self.functions.add(missing[1])
                self.add_functions(db)

    def add_functions(self, db):
        for name in self.functions:
            db.create_function(name, -1, lambda *values: None)

    def copy(self, without=None):
        """The tables of now without their rows. A view stands there as a table, because SQLite renames only those."""
        db = sqlite3.connect(":memory:", isolation_level=None)
        self.add_functions(db)
        for kind, name, sql in self.db.execute("select type, name, sql from sqlite_master where type in ('table', 'view')").fetchall():
            if name.lower() == without or name.startswith("sqlite_"):
                continue
            if kind == "view":
                # A view whose table is gone has no columns.
                rows, _ = self.attempt(self.db, f'pragma table_xinfo("{name}")')
                columns = ", ".join('"' + row[1].replace('"', '""') + '"' for row in rows or [])
                sql = f'create table "{name}" ({columns})'
            self.attempt(db, sql)
        db.execute("create table judge_dummy (a)")
        return db


class Statement:
    def __init__(self, world, index, base, text, prepare):
        self.world, self.index, self.base, self.prepare = world, index, base, prepare
        self.text = text.rstrip().removesuffix(";")
        self.words = tokens_of(self.text)
        self.meaning, self.tables = {}, {}

    def place(self, i):
        return (self.index, self.base + self.words[i].start)

    def run(self):
        world, words = self.world, self.words
        first = words[0].name
        head = [token.name for token in words[:8]]
        kind = next((name for name in head[1:4] if name in ("table", "view", "index", "trigger")), None)
        is_query = first in ("select", "with", "insert", "update", "delete", "replace", "values")
        if first in ("begin", "commit", "end", "pragma", "rollback", "analyze", "vacuum"):
            for i, token in enumerate(words):
                if token.is_word:
                    world.use(self.place(i), "setting", [])
            return None
        i = next((i for i, token in enumerate(words) if i > head.index(kind) and token.name not in ("if", "not", "exists")), 0) if kind else 0
        i += 2 if kind and i + 2 < len(words) and words[i + 1].name == "." else 0
        old = world.objects.get(words[i].name) if kind else None
        if first == "drop" and kind:
            world.removed(self.place(i), kind, [old] if old else [])
        if first == "alter":
            self.alter_before(i, old)
        text = f"explain {self.text}" if is_query and self.prepare else self.text
        _, error = world.attempt(world.db, text)
        if error:
            return world.fail((self.index, self.base), len(self.text), error)
        if first == "drop" and kind:
            world.objects.pop(words[i].name, None)
        elif first == "alter":
            self.alter_after(i, old)
        elif first == "create" and kind:
            self.create(kind, i, old)
        elif is_query:
            self.explain(None)
        return None

    # What a statement makes.
    def create(self, kind, i, old):
        world = self.world
        name = self.words[i].name
        if old:
            return world.declare(old, self.place(i), kind, name, is_skipped=True)
        world.made += 1
        key = world.objects[name] = (kind, name, world.made)
        world.declare(key, self.place(i), kind, name)
        on = next((j for j, token in enumerate(self.words) if j > i and token.name == "on"), None) if kind in ("index", "trigger") else None
        if kind == "table":
            self.column_definitions(key, name, i)
        self.explain(i)
        if on and self.place(on + 1) not in world.sites:
            table = world.objects.get(self.words[on + 1].name)
            world.use(self.place(on + 1), table[0] if table else "table", [table] if table else [])
        if kind == "view":
            for column, keys in self.outputs(name, i):
                world.columns[(key, column)] = keys
        return None

    def column_definitions(self, key, name, i):
        """The first word of each item in the brackets that SQLite has made a column of."""
        world = self.world
        real = [row[1].lower() for row in world.db.execute(f'pragma table_xinfo("{name}")')]
        depth = self.words[i].depth
        for j, token in enumerate(self.words[1:], 1):
            before = self.words[j - 1]
            starts = j > i + 1 and token.depth == depth + 1 and before.name in ("(", ",") and before.depth <= depth + 1
            if starts and before.name == "(" and j - 1 != i + 1:
                starts = False
            if starts and token.name in real:
                self.new_column(key, j)
                real.remove(token.name)

    def new_column(self, key, j):
        name = self.words[j].name
        column = ("column", key, name)
        self.world.columns[(key, name)] = [column]
        self.world.declare(column, self.place(j), "column", name)

    def alter_before(self, i, old):
        words, world = self.words, self.world
        world.use(self.place(i), old[0] if old else "table", [old] if old else [])
        action = [token.name for token in words[i + 1 : i + 3]]
        if action[0] in ("rename", "drop") and action != ["rename", "to"]:
            j = i + 2 + (words[i + 2].name == "column")
            world.use(self.place(j), "column", world.columns.get((old, words[j].name), []))

    def alter_after(self, i, old):
        words, world = self.words, self.world
        action = [token.name for token in words[i + 1 : i + 3]]
        last = len(words) - 1
        if action == ["rename", "to"]:
            world.objects[words[last].name] = world.objects.pop(words[i].name)
            world.declare(old, self.place(last), "table", words[last].name)
        elif action[0] == "rename":
            keys = world.columns.pop((old, words[last - 2].name))
            world.columns[(old, words[last].name)] = keys
            world.declare(keys[0], self.place(last), "column", words[last].name)
        elif action[0] == "add":
            j = i + 2 + (words[i + 2].name == "column")
            self.new_column(old, j)
            if j + 1 < len(words) and words[j + 1].is_word:
                world.use(self.place(j + 1), "type", [])
            for j, token in enumerate(words):
                if token.name == "references":
                    table = world.objects.get(words[j + 1].name)
                    world.use(self.place(j + 1), "table", [table] if table else [])
                    if j + 3 < len(words) and words[j + 2].name == "(":
                        world.use(self.place(j + 3), "column", world.columns.get((table, words[j + 3].name), []))

    # What the names in it mean.
    def explain(self, i):
        """The word `i` is the name of what the statement makes, if it makes something."""
        world, words = self.world, self.words
        spelled = {token.name for token in words if token.is_word}
        name = words[i].name if i is not None else None
        db = world.copy(without=name)
        head = "" if i is not None else "create view judge_probe as " if self.is_select() else "create trigger judge_probe after insert on judge_dummy begin "
        text = f"{head}{self.text}{'; end' if head.startswith('create trigger') else ''}"
        _, error = world.attempt(db, text)
        self.check = lambda places: self.trace(db, changed(self.text, words, places), i, words[places[0]].name if places else "")
        if not error:
            probe = name or "judge_probe"
            for table in sorted(spelled & set(world.objects)):
                key = world.objects[table]
                if key[0] not in ("table", "view"):
                    continue
                self.renamed(db, FRESH if table == name else probe, i, f'alter table "{table}" rename to {FRESH}', key[0], [key])
                for column in [column for owner, column in world.columns if owner == key and column in spelled]:
                    keys = world.columns[(key, column)]
                    if not self.renamed(db, probe, i, f'alter table "{table}" rename column "{column}" to {FRESH}', "column", keys, key):
                        self.followed(table, column, keys, name)
        if any(token.name == "select" for token in words):
            self.locals()
        for j, (kind, keys) in self.meaning.items():
            if keys is None:
                world.doubt(self.place(j), kind, "a column of a view that nobody has traced")
            else:
                world.use(self.place(j), kind, keys)
            if kind in ("table", "view"):
                self.tables[j] = keys[0]
        for j in self.tables:
            if j + 2 < len(words) and words[j + 1].name == "." and words[j + 2].is_word:
                world.owner(self.place(j + 2), self.tables[j])
        self.functions_and_rest(error)

    def is_select(self):
        if self.words[0].name != "with":
            return self.words[0].name in ("select", "values")
        return next(t.name for t in self.words if not t.depth and t.name in ("select", "insert", "update", "delete", "replace", "values")) in ("select", "values")

    def renamed(self, db, probe, i, command, kind, keys, owner=None):
        """SQLite renames something, and the names that it has changed in the statement mean that."""
        db.execute("savepoint judge")
        _, error = self.world.attempt(db, command)
        rows = db.execute("select sql from sqlite_master where lower(name) = ?", (probe,)).fetchall()
        db.execute("rollback to judge")
        db.execute("release judge")
        if error or not rows:
            return False
        # SQLite keeps the text from the name on; what stands in front of it can be shorter.
        tokens = [token.name for token in tokens_of(rows[0][0])]
        if probe == "judge_probe" and tokens[-1] == "end":
            tokens = tokens[:-2]
        offset = len(self.words) - len(tokens)
        for j, token in enumerate(tokens):
            # SQLite also rewrites `excluded`, the row that an INSERT did not put in.
            if token != FRESH or j + offset < 0 or j + offset == i or self.words[j + offset].name == "excluded":
                continue
            if not self.follows_using(j + offset):
                self.meaning.setdefault(j + offset, (kind, keys))
                if owner:
                    self.world.owner(self.place(j + offset), owner)
        return True

    def follows_using(self, j):
        """`WITH pick(a) AS ... USING (a)`: a rename of `a` in the other table changes both words, but only one means it."""
        opened = self.group(j)
        if not opened:
            return False
        lists = [k + 1 for k in range(len(self.words)) if self.is_cte(k) and self.words[k + 1].name == "("]
        same = [k for k, token in enumerate(self.words) if token.name == self.words[j].name and self.group(k)[-1:] and self.group(k)[-1] in lists]
        return j in same or bool(same) and self.words[opened[-1] - 1].name == "using"

    def followed(self, table, column, keys, without):
        """SQLite refuses to rename a column whose name goes on through a subquery. Then each use has to follow."""
        db = self.world.copy(without)
        places = [j for j, token in enumerate(self.words) if token.is_word and token.name == column and j not in self.meaning]
        if any(self.follows_using(j) for j in places):
            return
        sql = db.execute("select sql from sqlite_master where lower(name) = ?", (table,)).fetchone()
        if not sql or not places or self.world.attempt(db, f'alter table "{table}" rename column "{column}" to {FRESH}')[1]:
            return
        start = next((i for i, token in enumerate(self.words) if token.name == without), None) if without else None
        fresh = lambda some: self.trace(db, changed(self.text, self.words, some), start, column)
        right = fresh(places)
        if right and all(fresh([each for each in places if each != left]) != right for left in places):
            for j in places:
                self.meaning[j] = ("column", keys)

    def trace(self, db, text, i, name):
        """What a query reads, or nothing if it is wrong. `name` is what the changed words were before."""
        if i is not None:
            body = next((token for token in self.words[i:] if token.name == "as" and token.depth == self.words[i].depth), None)
            if not body:
                return None
            text = text[body.end :]
        seen = []
        db.set_authorizer(lambda *values: seen.append(values[:4]) or sqlite3.SQLITE_OK)
        _, error = self.world.attempt(db, f"explain {text}")
        db.set_authorizer(None)
        return None if error else [str(each).lower().replace(FRESH, name) for each in seen]

    def group(self, i):
        """The brackets around a word, from the outermost."""
        found = []
        for j, token in enumerate(self.words[:i]):
            if token.name == "(":
                found.append(j)
            elif token.name == ")":
                found.pop()
        return tuple(found)

    def locals(self):
        words, world = self.words, self.world
        found = {}
        for i, token in enumerate(words):
            kind = self.declares(i) if token.is_word and i not in self.meaning else None
            if kind:
                found.setdefault(token.name, []).append((i, kind))
        for name, declared in found.items():
            uses = {i: [] for i, _ in declared}
            for j, token in enumerate(words):
                if token.name != name or not token.is_word or j in uses or j in self.meaning:
                    continue
                around = [i for i, kind in declared if kind != "output" and self.group(i) == self.group(j)[: len(self.group(i))]]
                if around:
                    deepest = max(len(self.group(i)) for i in around)
                    near = [i for i in around if len(self.group(i)) == deepest]
                    if len(near) == 1:
                        uses[near[0]].append(j)
            for i, kind in declared:
                key = ("local", self.place(i))
                world.declare(key, self.place(i), kind, name)
                if kind == "output":
                    free = [j for j, token in enumerate(words) if token.name == name and token.is_word and j not in uses and j not in self.meaning]
                    inside = [j for j in free if self.group(j) == self.group(i)]
                    uses[i] = next((some for some in (free, inside) if some and self.proves(i, some)), [])
                elif not self.proves(i, uses[i]):
                    continue
                for j in uses[i]:
                    self.meaning[j] = ("column" if kind == "output" else kind, [key])
                table = self.meaning.get(i - 1 - (words[i - 1].name == "as"))
                if kind == "alias" and table and table[1] and table[0] in ("table", "view"):
                    for j in [i, *uses[i]]:
                        world.owner(self.place(j), table[1][0])
                        self.tables[j] = table[1][0]

    def proves(self, i, uses):
        """Whether a new name for the word `i` needs all of these uses to follow, and no other."""
        right = self.check([])
        return right is not None and self.check([i, *uses]) == right and all(
            self.check([i, *(each for each in uses if each != left)]) != right for left in uses
        )

    def declares(self, i):
        """Whether a word gives a new name: to a query in WITH, to a table, or to a column of a result."""
        words = self.words
        before, after = words[i - 1] if i else None, words[i + 1] if i + 1 < len(words) else None
        if before is None:
            return None
        if self.is_cte(i):
            return "cte"
        opened = self.group(i)
        if opened and before.name in ("(", ",") and after and after.name in (")", ",") and self.is_cte(opened[-1] - 1):
            return "output"
        j = i - 1
        if before.name == "as":
            j = i - 2
            if self.is_cast(i):
                return None
        elif not (before.name == ")" or before.is_word):
            return None
        ctes = {token.name for k, token in enumerate(words) if self.is_cte(k)}
        if words[j].name == ")":
            opening = next(k for k in range(j, -1, -1) if words[k].name == "(" and words[k].depth == words[j].depth)
            j = opening - words[opening - 1].is_word
            is_table = words[j - 1].name in ("from", "join", ",") and before.name != "as" or words[j - 1].name in ("from", "join")
        else:
            is_table = self.meaning.get(j, ("",))[0] in ("table", "view") or words[j].name in ctes and words[j - 1].name in ("from", "join", ",")
        if is_table:
            return "alias"
        return "output" if before.name == "as" else None

    def is_cte(self, k):
        """`name AS (` or `name (a, b) AS (` behind WITH or a comma."""
        words = self.words
        if k < 1 or not words[k].is_word or words[k - 1].name not in ("with", "recursive", ","):
            return False
        i = k + 1
        if i < len(words) and words[i].name == "(":
            i = next((j for j in range(i + 1, len(words)) if words[j].name == ")" and words[j].depth == words[i].depth), len(words)) + 1
        return i + 1 < len(words) and words[i].name == "as" and words[i + 1].name in ("(", "materialized", "not")

    def is_cast(self, i):
        opened = self.group(i)
        return bool(opened) and self.words[i - 1].name == "as" and self.words[opened[-1] - 1].name == "cast"

    def outputs(self, view, i):
        """The columns of a view with what gives each its name."""
        words, world = self.words, self.world
        # A view that cannot be read has no columns.
        rows, _ = world.attempt(world.db, f'pragma table_xinfo("{view}")')
        real = [row[1].lower() for row in rows or []]
        start = next(j for j, token in enumerate(words) if j > i and token.name == "select" and token.depth == words[i].depth)
        named = {}
        for j in range(start, len(words)):
            token = words[j]
            after = words[j + 1] if j + 1 < len(words) else None
            if token.depth == words[i].depth and token.is_word and (after is None or after.name in (",", "from") and after.depth == token.depth):
                named.setdefault(token.name, j)
            if token.name == "from" and token.depth == words[i].depth:
                break
        for column in real:
            j = named.get(column)
            if j is None:
                owners = [keys for (owner, name), keys in world.columns.items() if name == column and [owner] in [k for _, k in self.meaning.values()]]
                yield column, owners[0] if len(owners) == 1 else None
            elif j in self.meaning:
                yield column, self.meaning[j][1]
            else:
                yield column, [("local", self.place(j))] if ("local", self.place(j)) in world.entities else None

    def functions_and_rest(self, error):
        for i, token in enumerate(self.words):
            place = self.place(i)
            if not token.is_word or place in self.world.sites:
                continue
            before = self.world.sites.get(self.place(i - 1), {}) if i else {}
            if token.name in ("new", "old", "excluded") or before.get("declares") and before["kind"] == "column" or self.is_cast(i):
                self.world.use(place, "variable" if token.name in ("new", "old", "excluded") else "type", [])
                continue
            after = self.words[i + 1].name if i + 1 < len(self.words) else ""
            if after == "(" and self.words[i - 1].name not in ("table", "into", "exists"):
                self.world.use(place, "function", [])
            elif error:
                self.world.doubt(place, "name", f"SQLite cannot rename in it: {error}")
