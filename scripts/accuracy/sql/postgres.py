"""PostgreSQL as the judge: it loads a project statement by statement and says what each name in it means."""
import os
import re
import subprocess

import psycopg2
from pglast import Error as ParseError
from pglast.parser import split

from reader import CLOSE, OPEN, Reader, raw_expression, raw_statements, tokens_of
from trees import inner, parse, raw_nodes
from world import World

TREES = "/work/trees"
SERVER = "-c fsync=off -c session_preload_libraries=tree_hook -c listen_addresses='' -c autovacuum=off -k /work"
RELATION_KINDS = {"r": "table", "p": "table", "f": "table", "v": "view", "m": "view", "i": "index", "I": "index"}
# How the catalogs look after a load. Every row is text, and no number of an object is in it.
CATALOG = """
select 'relation', c.oid::regclass::text, c.relkind::text, null from pg_class c where c.oid >= 16384 and relkind <> 't' and relnamespace <> 'pg_toast'::regnamespace
union all select 'column', attrelid::regclass::text, concat_ws(' ', attnum, attname, format_type(atttypid, atttypmod), attnotnull, attisdropped),
  (select pg_get_expr(adbin, adrelid) from pg_attrdef where adrelid = attrelid and adnum = attnum) from pg_attribute a join pg_class c on c.oid = attrelid
  where attrelid >= 16384 and attnum > 0 and not attisdropped and c.relnamespace <> 'pg_toast'::regnamespace
union all select 'view', oid::regclass::text, pg_get_viewdef(oid), null from pg_class where oid >= 16384 and relkind in ('v', 'm')
union all select 'index', indexrelid::regclass::text, pg_get_indexdef(indexrelid), null from pg_index where indexrelid >= 16384 and indrelid::regclass::text not like 'pg_toast%'
union all select 'constraint', conrelid::regclass::text, concat_ws(' ', conname, pg_get_constraintdef(oid)), null from pg_constraint where oid >= 16384
union all select 'trigger', tgrelid::regclass::text, pg_get_triggerdef(oid), null from pg_trigger where oid >= 16384 and not tgisinternal
union all select 'function', oid::regprocedure::text, concat_ws(' ', proargnames::text, pg_get_function_result(oid), prosrc), null from pg_proc where oid >= 16384
union all select 'policy', polrelid::regclass::text, concat_ws(' ', polname, pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid)), null from pg_policy
union all select 'type', oid::regtype::text, concat_ws(' ', typtype, (select string_agg(enumlabel, ',' order by enumsortorder) from pg_enum where enumtypid = t.oid)), null from pg_type t where oid >= 16384
union all select 'schema', nspname::text, null, null from pg_namespace where oid >= 16384
union all select 'comment', objoid::regclass::text, objsubid::text, description from pg_description where objoid >= 16384 and classoid = 'pg_class'::regclass
"""


# Words of PL/pgSQL that are plain names elsewhere.
PL_WORDS = set(
    "alias constant diagnostics elseif elsif exit found get loop message_text open perform query raise return_query reverse"
    " rowtype sqlerrm sqlstate stacked strict while exception warning notice info log debug hint errcode detail row_count"
    " array_lower foreach slice assert returned_sqlstate pg_exception_detail pg_exception_hint pg_exception_context".split()
)


def start_server():
    if not os.path.exists("/work/pg"):
        command = f'cp -r /opt/judge/pgdata /work/pg && TREE_FILE={TREES} pg_ctl -D /work/pg -w -s -l /work/log -o "{SERVER}" start'
        subprocess.run(command, shell=True, check=True, stdout=2)


def literal(token):
    return token.kind == "SCONST"


class Postgres(World):
    def __init__(self, project):
        super().__init__(project["files"])
        self.project = project
        self.plain = [self.readable(text) for text in self.texts]
        self.views, self.copies, self.parameters, self.functions = {}, {}, {}, {}
        self.bodies, self.checked, self.scope = [], set(), {}
        start_server()
        admin = psycopg2.connect(host="/work", user="postgres", dbname="postgres")
        admin.autocommit = True
        with admin.cursor() as cursor:
            cursor.execute("drop database if exists project with (force)")
            cursor.execute("select rolname from pg_roles where oid >= 16384 order by 1")
            for (role,) in cursor.fetchall():
                cursor.execute(f'drop role "{role}"')
            cursor.execute("create database project template template0")
        admin.close()
        self.connection = psycopg2.connect(host="/work", user="postgres", dbname="project")
        self.connection.autocommit = True
        self.cursor = self.connection.cursor()
        self.cursor.execute("create schema judge; create extension plpgsql_check schema judge")
        for statement in project.get("boot", []):
            self.cursor.execute(statement)
        self.load()
        self.rows = self.ask(CATALOG)
        self.connection.close()

    # The text as PostgreSQL can read it. Every name keeps its place.
    def readable(self, text):
        text = re.sub(r"[^\x00-\x7f]", "x", text)
        blank = lambda m: re.sub(r"[^\n]", " ", m[0])
        text = re.sub(r"^\\.*$", blank, text, flags=re.M)
        text = re.sub(r"(?<=stdin;)\n.*?^\s*$", blank, text, flags=re.M | re.S)
        if self.project.get("dialect") == "dbt":
            text = re.sub(r"\{%.*?%\}|\{#.*?#\}|\{\{\s*config.*?\}\}", blank, text, flags=re.S)
            text = re.sub(r"\{\{\s*ref\('(\w+)'\)\s*\}\}", lambda m: m[1].ljust(len(m[0])), text)
            text = re.sub(r"\{\{.*?\}\}", lambda m: "x" + "_" * (len(m[0]) - 1), text)
        numbers = {}

        def parameter(match):
            whole = match[1] if match.lastindex else None
            if whole:
                return whole.rjust(match.start(1) - match.start() + len(whole)).ljust(len(match[0]))
            # NULL fits every type. A name with fewer letters becomes a numbered parameter.
            name = re.search(r"\w+(?=\W*$)", match[0])[0]
            text = "NULL" if len(match[0]) > 3 else f"${numbers.setdefault(name, len(numbers) + 1)}"
            return text.ljust(len(match[0]))

        for pattern in self.project.get("parameters", []):
            text = re.sub(pattern, parameter, text)
        return text

    def declare(self, key, place, kind, name, is_skipped=False):
        # A template puts some names together while it runs. Nobody has written those.
        if not self.texts[place[0]].startswith("{", place[1]):
            super().declare(key, place, kind, name, is_skipped)

    def tokens(self, index):
        found = {}
        for start, text in [(0, self.plain[index]), *((base, text) for file, base, text in self.bodies if file == index)]:
            try:
                tokens = tokens_of(text)
            except ParseError:
                continue
            for token in tokens:
                offset = start + token.start
                if token.kind == "IDENT" and (not start or token.name not in PL_WORDS) or (index, offset) in self.sites:
                    found[offset] = self.texts[index][offset : start + token.end].strip('"')
        return sorted((offset, name) for offset, name in found.items() if "{" not in name)

    def catalog(self):
        return [" | ".join(map(str, row)) for row in self.rows]

    def hidden_texts(self):
        """Texts in function bodies. Loading a function does not show what they name."""
        for _, _, text in self.bodies:
            yield from (text[token.start : token.end] for token in tokens_of(text) if literal(token))

    # What the database says.
    def ask(self, query, *values):
        self.cursor.execute(query, values or None)
        return self.cursor.fetchall()

    def one(self, query, *values):
        rows = self.ask(query, *values)
        return rows[0][0] if rows else None

    def column(self, relation, number):
        key = ("column", relation, number)
        seen = set()
        while key not in self.entities and key not in seen:
            seen.add(key)
            if key in self.views:
                return self.views[key]
            if key in self.copies:
                key = self.copies[key]
                continue
            # A partition or a child takes the column of its parent.
            row = self.ask(
                "select p.attrelid, p.attnum from pg_inherits join pg_attribute c on c.attrelid = inhrelid and c.attnum = %s"
                " join pg_attribute p on p.attrelid = inhparent and p.attname = c.attname where inhrelid = %s order by inhseqno",
                key[2], key[1],
            )
            if row:
                key = ("column", *row[0])
        return [key]

    def column_named(self, relation, name):
        number = self.one("select attnum from pg_attribute where attrelid = %s and attname = %s and not attisdropped", relation, name)
        return self.column(relation, number) if number and number > 0 else []

    def result_column(self, function, number):
        names, modes, result = (self.ask(
            "select proargnames, proargmodes::text[], (select typrelid from pg_type where oid = prorettype) from pg_proc where oid = %s", function
        ) or [(None, None, None)])[0]
        if modes:
            outs = [name for name, mode in zip(names, modes) if mode in "obt"]
            return self.named_parameter(function, outs[number - 1]) if number <= len(outs) else []
        return self.column(result, number) if result else []

    def named_parameter(self, function, name):
        place = self.parameters.get(function, {}).get(name)
        return [("local", place)] if place else []

    def relation_kind(self, oid):
        return RELATION_KINDS.get(self.one("select relkind from pg_class where oid = %s", oid), "sequence")

    def constraint(self, relation, name):
        return ("constraint", self.one("select oid from pg_constraint where conrelid = %s and conname = %s", relation, name))

    def use_schema(self, place, name):
        self.use(place, "schema", [("schema", self.one("select oid from pg_namespace where nspname = %s", name))])

    def type_use(self, reader, chain):
        """The name of a type: one of the project, a table that is used as a type, or one of the database."""
        name = [reader.tokens[i].name for i in chain]
        oid = next(iter(self.named("type", "typname", name)), None)
        kind, key = "type", ("type", oid)
        if oid and key not in self.entities:
            relation = self.one("select typrelid from pg_type where oid = %s", oid)
            if ("rel", relation) in self.entities:
                kind, key = self.relation_kind(relation), ("rel", relation)
        if reader.tokens[chain[-1]].kind == "IDENT" or key in self.entities:
            self.use(reader.place(chain[-1]), kind, [key])
            if len(chain) > 1:
                self.use_schema(reader.place(chain[0]), name[0])

    def relation(self, node):
        """The table of a written name, before and after the statement."""
        name = tuple(filter(None, [node.get("schemaname"), node["relname"]]))
        if name not in self.scope:
            quoted = ".".join('"' + part.replace('"', '""') + '"' for part in name)
            self.scope[name] = self.one("select to_regclass(%s)::oid", quoted)
        return self.scope[name]

    def named(self, table, column, name, extra="", *values):
        """The numbers of the objects with a name, such as the functions `f`."""
        schema = {"proc": "pronamespace", "type": "typnamespace"}[table]
        visible = f"pg_{'function' if table == 'proc' else 'type'}_is_visible(oid)"
        where = f"{schema} = (select oid from pg_namespace where nspname = %s)" if len(name) > 1 else visible
        rows = self.ask(f"select oid, xmin::text from pg_{table} where {column} = %s and {where} {extra}", name[-1], *name[:-1][-1:], *values)
        return dict(rows)

    # Loading.
    def load(self):
        from ddl import Statement

        loaded = set()
        for group in self.project["load"]:
            files = [i for i, name in enumerate(self.names) if i not in loaded and re.search(group["files"], name)]
            loaded.update(files)
            for index in reversed(files) if group.get("reverse") else files:
                self.new_session()
                text, view = self.plain[index], ""
                if self.project.get("dialect") == "dbt":
                    name = re.sub(r".*/|\.sql$", "", self.names[index])
                    view = f"create view {name} as "
                try:
                    slices = [(part.start, part.stop) for part in split(text, with_parser=False, only_slices=True)]
                except ParseError as error:
                    self.fail((index, 0), len(text), str(error))
                    continue
                for start, stop in slices:
                    Statement(self, index, start, text[start:stop], group.get("prepare", False), view).run()
                self.check_functions(final=False)
        self.check_functions()

    def new_session(self):
        self.cursor.execute("reset all")
        for statement in self.project.get("session", []):
            self.cursor.execute(statement)

    def execute(self, text):
        """Runs a statement. Returns the trees of what it made PostgreSQL analyze, or the error."""
        open(TREES, "w").close()
        try:
            self.cursor.execute(text)
        except psycopg2.Error as error:
            return None, (error.diag.message_primary or str(error)).strip()
        return self.read_trees(), None

    @staticmethod
    def read_trees():
        with open(TREES, "rb") as file:
            data = file.read()
        result, position = [], 0
        while position < len(data):
            end = data.index(b"\n", position)
            size, length = map(int, data[position:end].split())
            source = data[end + 1 : end + 1 + size].decode()
            position = end + 1 + size + length
            result.append((source, data[end + 1 + size : position].decode()))
        return result

    # Function bodies. They mean what the database holds behind the file that makes them. If something is missing
    # there, they are asked again before somebody replaces them, or at the end.
    def check_function(self, function, final=True):
        from body import read_body

        if function in self.checked or function not in self.functions:
            return
        index, base, text, language = self.functions[function]
        path = self.one("show search_path")
        self.new_session()
        if language == "sql":
            trees, error = self.execute(f"select fmgr_sql_validator({function})")
            relations = []
        else:
            relations = [row[0] for row in self.ask("select distinct tgrelid from pg_trigger where tgfoid = %s order by 1", function)]
            is_trigger = self.one("select prorettype = 'trigger'::regtype from pg_proc where oid = %s", function)
            trees, error = [], "no trigger runs it" if is_trigger and not relations else None
            for relation in relations or ([] if is_trigger else [0]):
                found, failure = self.execute(f"select * from judge.plpgsql_check_function_tb({function}, {relation}, fatal_errors := false)")
                trees += found or []
                problems = [row[4] for row in self.cursor.fetchall() if row[7] == "error"] if found else []
                error = error or failure or (problems[0] if problems else None)
        if not error or final:
            self.checked.add(function)
            if error:
                self.errors.append([(index, base), f"function body: {error}"])
            read_body(self, function, index, base, text, language, trees or [], relations)
        self.ask("select set_config('search_path', %s, false)", path)

    def check_functions(self, final=True):
        for function in sorted(set(self.functions) - self.checked):
            self.check_function(function, final)
