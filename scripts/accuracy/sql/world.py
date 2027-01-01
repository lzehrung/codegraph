"""What each written name of a project means, as far as a database has said so."""
import re

OUTSIDE = "outside"
UNREAD = "not explained"


def code_start(text):
    """Where a statement starts behind the blanks and comments in front of it."""
    return re.match(r"(?:\s|--[^\n]*(?:\n|$)|/\*.*?\*/)*", text, re.S).end()


def utf16(text):
    return len(text) if text.isascii() else len(text.encode("utf-16-le")) // 2


class World:
    """Names are kept by place: the number of a file and the offset in it."""

    def __init__(self, project):
        self.project = project
        self.names = list(project["files"])
        self.texts = list(project["files"].values())
        self.sites = {}
        self.entities = {}
        self.near = {}
        self.errors = []
        self.dead = {}
        self.disagreements = []

    # A thing gets a name when it is made, and again by a rename. Each time counts as a period of its own.
    def declare(self, key, place, kind, name, is_skipped=False):
        """`is_skipped`: IF NOT EXISTS has found the thing, so this place gives it nothing."""
        periods = self.entities.setdefault(key, [])
        if not periods or periods[-1]["name"] != name:
            periods.append({"name": name, "places": [], "now": 0})
        places = periods[-1]["places"]
        if place not in places:
            places.append(place)
        if not is_skipped:
            periods[-1]["now"] = places.index(place)
        self.sites[place] = {"kind": kind, "keys": [(key, len(periods) - 1, places.index(place))], "declares": True}

    def use(self, place, kind, keys, reason=None):
        """`keys` is what the name means now: the last place that gave each thing its name."""
        found = []
        for key in keys:
            periods = self.entities.get(key)
            if periods:
                found.append((key, len(periods) - 1, periods[-1]["now"]))
        site = {"kind": kind, "keys": found}
        if not found:
            site["reason"] = reason or OUTSIDE
        known = self.sites.get(place)
        if known and known.get("declares"):
            return
        if known and known["keys"] != found and not known.get("unknown"):
            self.disagreements.append([place, known["kind"], kind])
            site = {"kind": kind, "keys": [], "unknown": True, "reason": "two answers"}
        self.sites[place] = site

    def removed(self, place, kind, keys):
        """A name in DROP IF EXISTS. If nothing has it now, a reader can still mean what had it before."""
        if any(key in self.entities for key in keys):
            self.use(place, kind, keys)
        else:
            self.doubt(place, kind, "nothing has this name at that moment")

    def doubt(self, place, kind, reason):
        self.sites.setdefault(place, {"kind": kind, "keys": [], "unknown": True, "reason": reason})

    def owner(self, place, key):
        """`place` names a column or an alias of the table `key`, which is a less exact answer for it."""
        periods = self.entities.get(key)
        if periods:
            self.near[place] = periods[-1]["places"][periods[-1]["now"]]

    def fail(self, place, length, message):
        self.errors.append([place, message])
        self.dead[place] = length

    def in_order(self):
        """The files as a migration tool loads them, each with its group. Numbers count as numbers: 2 comes before 10."""
        natural = lambda i: [int(part) if part.isdigit() else part for part in re.split(r"(\d+)", self.names[i])]
        rest = sorted(range(len(self.names)), key=natural)
        for group in self.project["load"]:
            chosen = [i for i in rest if re.search(group["files"], self.names[i])]
            rest = [i for i in rest if i not in chosen]
            for index in reversed(chosen) if group.get("reverse") else chosen:
                yield index, group

    def tokens(self, index):
        """Every name of a file as (offset, name), in order."""
        raise NotImplementedError

    def positions(self):
        """The line and column of an offset, both from 1."""
        starts = [[0, *(m.end() for m in re.finditer("\n", text))] for text in self.texts]

        def at(place):
            index, offset = place
            low, high = 0, len(starts[index])
            while high - low > 1:
                middle = (low + high) // 2
                low, high = (middle, high) if starts[index][middle] <= offset else (low, middle)
            return [index, low + 1, utf16(self.texts[index][starts[index][low] : offset]) + 1]

        return at

    def failures(self):
        """The statements that fail, by file and line."""
        at = self.positions()
        return {f"{self.names[place[0]]}:{at(place)[1]}": message for place, message in self.errors}

    def complete(self):
        """Gives each name that nobody has explained a site of its own, and returns all in order."""
        ordered = []
        for index in range(len(self.texts)):
            dead = sorted((offset, offset + length) for (file, offset), length in self.dead.items() if file == index)
            for offset, name in self.tokens(index):
                place = (index, offset)
                if place not in self.sites:
                    is_dead = any(start <= offset < end for start, end in dead)
                    self.doubt(place, "name", "the statement fails" if is_dead else UNREAD)
                ordered.append((place, name))
        return ordered

    def answers(self):
        at = self.positions()
        ordered = self.complete()
        sites, dropped = [], {}
        for i, (place, name) in enumerate(ordered):
            site = self.sites[place]
            targets, alternates = [], []
            for key, period, index in site["keys"]:
                periods = self.entities[key]
                places = periods[period]["places"]
                targets.append(at(places[index]))
                alternates += [at(each) for each in places if each != places[index]]
                if period:
                    # The statement that made it under another name is accepted, and lists nothing of the new one.
                    first = periods[0]["places"][0]
                    if first not in places:
                        alternates.append(at(first))
                        dropped.setdefault(first, []).append(at(place))
            declares = site.get("declares", False)
            row = {"at": at(place), "name": name, "role": "decl" if declares else site["kind"]}
            row.update(targets=targets, alternates=alternates, declares=declares, unknown=site.get("unknown", False))
            row["reason"] = site["kind"] if declares else site.get("reason")
            sites.append(row)
            near = self.near.get(place)
            if site["kind"] == "schema" and not declares:
                # `app` in `app.orders` leads to the table as well.
                behind = self.sites[ordered[i + 1][0]] if i + 1 < len(ordered) else {"keys": []}
                near = next((self.entities[key][period]["places"][index] for key, period, index in behind["keys"]), None)
                if near:
                    self.near[place] = near
            if near and not declares:
                dropped.setdefault(near, []).append(at(place))
        declarations = []
        for periods in self.entities.values():
            for period in periods:
                for place in period["places"]:
                    others = [at(each) for each in period["places"] if each != place]
                    declarations.append({"at": at(place), "optional": others, "dropped": dropped.get(place, [])})
        declarations.sort(key=lambda each: each["at"])
        relations = sorted(["near", [at(place)], [at(table)]] for place, table in self.near.items())
        return {
            "files": self.names,
            "sites": sites,
            "declarations": declarations,
            "relations": relations,
            "disagreements": [[at(place), *rest] for place, *rest in self.disagreements],
            "errors": [[*at(place), message] for place, message in self.errors],
        }

    def bindings(self):
        """What each name means, by the words in front of it on its line. A rename must not change it."""
        at = self.positions()

        def number(place):
            text = self.texts[place[0]]
            line = text.rfind("\n", 0, place[1]) + 1
            return [place[0], at(place)[1], len(re.findall(r"\w+", text[line : place[1]]))]

        numbers = {place: number(place) for place, _ in self.complete()}
        rows = {}
        for place, number in numbers.items():
            site = self.sites[place]
            targets = [numbers.get(self.entities[key][period]["places"][index]) for key, period, index in site["keys"]]
            rows[tuple(number)] = [site["kind"], targets, site.get("reason"), site.get("unknown", False)]
        return rows


def edited(files, table, renames):
    """The files with the edits of some renames."""
    lines = {file: text.split("\n") for file, text in files.items()}
    changes = {}
    for rename in renames:
        for edit in rename["edits"]:
            index, line, column = edit["start"]
            changes[(table[index], line, column)] = edit
    for (file, line, column), edit in sorted(changes.items(), key=lambda each: each[0], reverse=True):
        text = lines[file][line - 1]
        start, end = column - 1, edit["end"][2] - 1
        if edit["end"][1] != line or text[start:end] != edit["before"]:
            raise ValueError(f"The edit at {file}:{line}:{column} does not fit the text.")
        lines[file][line - 1] = text[:start] + edit["after"] + text[end:]
    return {file: "\n".join(text) for file, text in lines.items()}


def judge_renames(project, load):
    """Loads the project again with each group of renames. A group that fails is judged in halves."""
    base = load(project)
    table, at = base.names, base.positions()
    explained = [at(place) for place, site in base.sites.items() if not site.get("unknown")]
    # The edit of a name in quotes starts behind the first one.
    explained = {(file, line, column + quote) for file, line, column in explained for quote in (0, 1)}

    def broken(renames):
        head = load({**project, "files": edited(project["files"], table, renames)})
        back = {rename["next"].lower(): rename["name"].strip('"`').lower() for rename in renames}
        words = re.compile("|".join(sorted(map(re.escape, back), key=len, reverse=True)))

        def restored(row):
            # PostgreSQL writes quotes only around the names that need them, and it has read `x` for other letters.
            row = words.sub(lambda m: back[m[0]], row.lower().replace('"', ""))
            return re.sub(r"[^\x00-\x7f]", "x", row)

        # A statement that fails anyway can fail for another reason.
        failures = base.failures()
        for place, message in head.failures().items():
            if place not in failures:
                return f"load: {place}: {message}"
        old, new = sorted(map(restored, base.catalog())), sorted(map(restored, head.catalog()))
        if old != new:
            lost, gained = [row for row in old if row not in new], [row for row in new if row not in old]
            return f"catalog: {(gained or lost or ['another number of rows'])[0][:300]}"
        old, new = base.bindings(), head.bindings()
        for number, row in old.items():
            if not row[3] and new.get(number) != row:
                return f"binding: {table[number[0]]}:{number[1]} word {number[2]} was {row}, is {new.get(number)}"
        return None

    def verdict(rename):
        name = re.escape(rename["name"].strip('"`'))
        if any(re.search(rf"\b{name}\b", text, re.I) for text in base.hidden_texts()):
            return {"verdict": "unknown", "why": "a text in a function body has the name"}
        if any(tuple(edit["start"]) not in explained for edit in rename["edits"]):
            return {"verdict": "unknown", "why": "nobody has explained a name that gets another one"}
        return {"verdict": "equivalent"}

    def judge(renames):
        why = broken(renames)
        if not why:
            return [verdict(rename) for rename in renames]
        if len(renames) == 1:
            return [{"verdict": "falseSafe", "why": why}]
        middle = len(renames) // 2
        return judge(renames[:middle]) + judge(renames[middle:])

    return [judge(group) for group in project["renames"]]
