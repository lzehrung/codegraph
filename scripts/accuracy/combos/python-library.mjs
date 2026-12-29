// What Python's own containers and functions do with values of the project: how code copies, changes and reads each kind,
// and in how many ways it writes an attribute. `run-python.py` holds the tables to what the running Python has, so a
// method, a function or an operator that is missing here stops the run.

import { HIDDEN, hooks, SPECIAL, specialPrograms } from "./python-special.mjs";

/** Lines that leave nothing but `NEW` in the container `X`. */
const change = (...lines) => ({ as: "change", lines });
/** An expression that gives a container of the kind `to`, or of the same kind, with what `X` has. */
const copy = (code, to) => ({ as: "copy", code, to });
/** One value of `X`, or lines that print the `FEE` of each. */
const read = (...lines) => ({ as: "read", lines });
/** It gives no value of the container and changes none. */
const ask = (line) => ({ as: "ask", lines: [line] });
/** It takes no container. */
const none = [];

const SET_METHODS = {
  __and__: copy("X & {*X}"),
  __contains__: ask("NEW in X"),
  __iter__: read("next(iter(X))"),
  __len__: ask("len(X)"),
  __or__: copy("X | set()"),
  __rand__: copy("type(X)({*X}.__rand__({*X}))"),
  __ror__: copy("type(X)({*X}.__ror__(set()))"),
  __rsub__: copy("type(X)(set().__rsub__({*X}))"),
  __rxor__: copy("type(X)({*X}.__rxor__(set()))"),
  __sub__: copy("X - set()"),
  __xor__: copy("X ^ set()"),
  copy: copy("X.copy()"),
  difference: copy("X.difference([])"),
  intersection: copy("X.intersection([*X])"),
  isdisjoint: ask("X.isdisjoint([NEW])"),
  issubset: ask("X.issubset([NEW])"),
  issuperset: ask("X.issuperset([NEW])"),
  symmetric_difference: copy("X.symmetric_difference([])"),
  union: copy("X.union([])"),
};
const LIST_METHODS = {
  __add__: copy("X + type(X)()"),
  __contains__: ask("NEW in X"),
  __delitem__: change("X.append(NEW)", "del X[0]"),
  __getitem__: [read("X[-1]"), read("X[0]")],
  __iadd__: change("X += [NEW]", "del X[0]"),
  __imul__: change("X.append(NEW)", "del X[0]", "X *= 2"),
  __iter__: [read("for each in X:", "    print(each.FEE)"), read("[each for each in X][-1]"), read("[*X][-1]")],
  __len__: ask("len(X)"),
  __mul__: copy("X * 2"),
  __reversed__: read("next(reversed(X))"),
  __rmul__: copy("2 * X"),
  __setitem__: change("X[0] = NEW"),
  append: change("X.append(NEW)", "X.remove(X[0])"),
  clear: change("X.clear()", "X.append(NEW)"),
  copy: copy("X.copy()"),
  count: ask("X.count(NEW)"),
  extend: change("X.clear()", "X.extend([NEW])"),
  index: ask("X.index(X[0])"),
  insert: change("X.insert(0, NEW)", "X.pop()"),
  pop: read("X.pop()"),
  remove: change("X.insert(0, NEW)", "X.remove(X[1])"),
  reverse: change("X.append(NEW)", "del X[0]", "X.reverse()"),
};
const DICT_METHODS = {
  __contains__: ask('"a" in X'),
  __delitem__: change('del X["a"]', 'X["a"] = NEW'),
  __getitem__: read('X["a"]'),
  __ior__: change('X |= {"a": NEW}'),
  __iter__: [read("[X[each] for each in X][-1]"), read("for each in X:", "    print(X[each].FEE)")],
  __len__: ask("len(X)"),
  __or__: copy("X | {}"),
  __reversed__: read("X[next(reversed(X))]"),
  __ror__: copy("{} | X"),
  __setitem__: change('X["a"] = NEW'),
  clear: change("X.clear()", 'X["a"] = NEW'),
  copy: copy("X.copy()"),
  fromkeys: copy('dict.fromkeys("a", X["a"])', "dict"),
  get: [read('X.get("a")'), read('X.get("a", X["a"])')],
  items: [read("for _, each in X.items():", "    print(each.FEE)"), read("[*X.items()][-1][1]")],
  keys: read("X[[*X.keys()][-1]]"),
  pop: [read('X.pop("a")'), read('X.pop("a", None)')],
  popitem: read("X.popitem()[1]"),
  setdefault: [read('X.setdefault("a", None)'), change("X.clear()", 'X.setdefault("a", NEW)')],
  update: [change('X.update({"a": NEW})'), change("X.update(a=NEW)")],
  values: [
    read("for each in X.values():", "    print(each.FEE)"),
    read("[*X.values()][-1]"),
    copy("X.values()", "view"),
    read("next(iter(X.values()))"),
  ],
};

/** How code makes each kind with `OLD` in it, how it goes through what is in there, and what each method does. */
export const KINDS = {
  list: {
    made: "[OLD]",
    each: "X",
    methods: {
      ...LIST_METHODS,
      __getitem__: [...LIST_METHODS.__getitem__, copy("X[:]"), copy("X[::-1]"), copy("X[-1:]")],
      __setitem__: [LIST_METHODS.__setitem__, change("X[:] = [NEW]")],
      pop: [read("X.pop()"), read("X.pop(0)")],
      sort: change("X[0] = NEW", "X.sort(key=lambda _: 0)"),
    },
  },
  dict: { made: '{"a": OLD}', each: "X.values()", methods: DICT_METHODS },
  set: {
    made: "{OLD}",
    each: "X",
    methods: {
      ...SET_METHODS,
      __iand__: change("X.add(NEW)", "X &= {[*X][0]}", "X.clear()", "X.add(NEW)"),
      __ior__: change("X.clear()", "X |= {NEW}"),
      __isub__: change("X -= {*X}", "X.add(NEW)"),
      __ixor__: change("X.clear()", "X ^= {NEW}"),
      add: change("X.clear()", "X.add(NEW)"),
      clear: change("X.clear()", "X.add(NEW)"),
      difference_update: change("X.difference_update([*X])", "X.add(NEW)"),
      discard: change("X.discard([*X][0])", "X.add(NEW)"),
      intersection_update: change("X.intersection_update([])", "X.add(NEW)"),
      pop: [read("X.pop()"), change("X.pop()", "X.add(NEW)")],
      remove: change("X.remove([*X][0])", "X.add(NEW)"),
      symmetric_difference_update: change("X.clear()", "X.symmetric_difference_update([NEW])"),
      update: change("X.clear()", "X.update([NEW])"),
    },
  },
  frozenset: { made: "frozenset([OLD])", each: "X", methods: SET_METHODS },
  deque: {
    made: "deque([OLD])",
    each: "X",
    methods: {
      ...LIST_METHODS,
      __copy__: copy("X.__copy__()"),
      appendleft: change("X.appendleft(NEW)", "X.pop()"),
      extendleft: change("X.clear()", "X.extendleft([NEW])"),
      maxlen: ask("X.maxlen"),
      popleft: read("X.popleft()"),
      rotate: change("X.append(NEW)", "X.rotate(1)", "X.pop()"),
    },
  },
  defaultdict: {
    made: "defaultdict(None, a=OLD)",
    each: "X.values()",
    methods: {
      ...DICT_METHODS,
      __copy__: copy("X.__copy__()"),
      __missing__: change("X.clear()", "X.default_factory = lambda: NEW", 'X.__missing__("a")'),
      default_factory: change("X.clear()", "X.default_factory = lambda: NEW", 'X["a"]'),
    },
  },
  OrderedDict: {
    made: "OrderedDict(a=OLD)",
    each: "X.values()",
    methods: { ...DICT_METHODS, move_to_end: change('X["a"] = NEW', 'X.move_to_end("a")') },
  },
  ChainMap: {
    made: 'ChainMap({"a": OLD})',
    each: "X.values()",
    methods: {
      ...DICT_METHODS,
      __bool__: ask("bool(X)"),
      __copy__: copy("X.__copy__()"),
      // It only says that a chain has none.
      __reversed__: none,
      __missing__: ask('"b" in X or X.get("b")'),
      maps: [copy("X.maps[0]", "dict"), change('X.maps[0]["a"] = NEW')],
      new_child: [copy("X.new_child()"), copy('X.new_child({"b": NEW}).parents')],
      parents: copy("X.new_child().parents"),
    },
  },
  Counter: {
    made: "Counter([OLD])",
    each: "X",
    methods: {
      __add__: copy("X + Counter()"),
      __and__: copy("X & X"),
      __contains__: ask("NEW in X"),
      __delitem__: change("del X[next(iter(X))]", "X[NEW] = 1"),
      __getitem__: ask("X[NEW]"),
      __iadd__: change("X.clear()", "X += Counter([NEW])"),
      __iand__: change("X &= Counter()", "X[NEW] = 1"),
      __ior__: change("X.clear()", "X |= Counter([NEW])"),
      __isub__: change("X -= X", "X[NEW] = 1"),
      __iter__: [read("for each in X:", "    print(each.FEE)"), read("next(iter(X))")],
      __len__: ask("len(X)"),
      __missing__: ask("X[None]"),
      __neg__: ask("-X"),
      __or__: copy("X | Counter()"),
      __pos__: copy("+X"),
      __reversed__: read("next(reversed(X))"),
      __ror__: copy("Counter({} | X)"),
      __setitem__: change("X.clear()", "X[NEW] = 1"),
      __sub__: copy("X - Counter()"),
      clear: change("X.clear()", "X[NEW] = 1"),
      copy: copy("X.copy()"),
      elements: read("[*X.elements()][-1]"),
      // It only says that a counter has none.
      fromkeys: none,
      get: ask("X.get(NEW)"),
      items: [read("for each, _ in X.items():", "    print(each.FEE)"), read("[*X.items()][-1][0]")],
      keys: read("[*X.keys()][-1]"),
      most_common: read("X.most_common(1)[0][0]"),
      pop: change("X.pop(next(iter(X)))", "X[NEW] = 1"),
      popitem: read("X.popitem()[0]"),
      setdefault: change("X.clear()", "X.setdefault(NEW, 1)"),
      subtract: change("X.clear()", "X.subtract([NEW])", "X[NEW] = 1"),
      total: ask("X.total()"),
      update: change("X.clear()", "X.update([NEW])"),
      values: ask("X.values()"),
    },
  },
  // What the functions below give besides.
  tuple: {
    made: "(OLD,)",
    each: "X",
    methods: { count: ask("X.count(NEW)"), index: ask("X.index(X[0])"), __getitem__: [read("X[-1]"), copy("X[:]")] },
  },
  view: { each: "X", methods: { __iter__: [read("[*X][-1]"), read("for each in X:", "    print(each.FEE)")] } },
  iterator: {
    each: "X",
    methods: { __next__: [read("next(X)"), read("for each in X:", "    print(each.FEE)"), read("X.__next__()")] },
  },
};

/** What each function does with a container `X`, whose values are `EACH`. */
export const FUNCTIONS = {
  builtins: {
    ...Object.fromEntries(
      (
        "abs aiter anext ascii bin breakpoint bytearray bytes chr classmethod compile complex copyright credits delattr " +
        "divmod eval exec exit float format getattr globals hasattr hash help hex id input int issubclass license locals " +
        "memoryview object oct open ord pow property quit range repr round setattr staticmethod str super vars"
      )
        .split(" ")
        .map((name) => [name, none]),
    ),
    all: ask("all(EACH)"),
    any: ask("any(EACH)"),
    bool: ask("bool(X)"),
    callable: ask("callable(X)"),
    dict: copy('dict(zip("a", EACH))', "dict"),
    dir: ask("dir(X)"),
    enumerate: [read("for _, each in enumerate(EACH):", "    print(each.FEE)"), read("[*enumerate(EACH)][-1][1]")],
    filter: copy("filter(None, EACH)", "iterator"),
    frozenset: copy("frozenset(EACH)", "frozenset"),
    isinstance: ask("isinstance(X, object)"),
    iter: copy("iter(EACH)", "iterator"),
    len: ask("len(X)"),
    list: [copy("list(EACH)", "list"), read("list(EACH)[-1]")],
    map: copy("map(lambda each: each, EACH)", "iterator"),
    max: read("max(EACH, key=lambda _: 0)"),
    min: read("min(EACH, key=lambda _: 0)"),
    next: [read("next(iter(EACH))"), read("next(iter(EACH), None)")],
    print: ask("print(*[0 for _ in EACH])"),
    reversed: copy("reversed([*EACH])", "iterator"),
    set: copy("set(EACH)", "set"),
    slice: read("[*EACH][slice(None)][-1]"),
    sorted: [copy("sorted(EACH, key=lambda _: 0)", "list"), read("sorted(EACH, key=lambda _: 0)[-1]")],
    sum: copy("sum([[*EACH]], [])", "list"),
    tuple: copy("tuple(EACH)", "tuple"),
    type: [
      read("type([*EACH][-1])()"),
      read('type("Made", (Rival,), {})()'),
      read('type("Made", (Rival, OLD_CLASS), {})()'),
    ],
    zip: [read("for each, _ in zip(EACH, 'ab'):", "    print(each.FEE)"), read("[*zip(EACH)][-1][0]")],
  },
  itertools: {
    accumulate: copy("itertools.accumulate(EACH, lambda _, each: each)", "iterator"),
    batched: read("next(itertools.batched(EACH, 1))[0]"),
    chain: [copy("itertools.chain(EACH)", "iterator"), copy("itertools.chain.from_iterable([EACH])", "iterator")],
    combinations: read("[*itertools.combinations(EACH, 1)][-1][0]"),
    combinations_with_replacement: read("[*itertools.combinations_with_replacement(EACH, 1)][-1][0]"),
    compress: copy("itertools.compress(EACH, [1, 1])", "iterator"),
    count: none,
    cycle: read("next(itertools.cycle(EACH))"),
    dropwhile: copy("itertools.dropwhile(lambda _: False, EACH)", "iterator"),
    filterfalse: copy("itertools.filterfalse(lambda _: False, EACH)", "iterator"),
    groupby: read("[*next(itertools.groupby(EACH, key=lambda _: 0))[1]][-1]"),
    islice: copy("itertools.islice(EACH, 2)", "iterator"),
    pairwise: read("[*itertools.pairwise([*EACH, *EACH])][-1][1]"),
    permutations: read("[*itertools.permutations(EACH, 1)][-1][0]"),
    product: read("[*itertools.product(EACH, [1])][-1][0]"),
    repeat: copy("next(itertools.repeat(X))"),
    starmap: copy("itertools.starmap(lambda each: each, zip(EACH))", "iterator"),
    takewhile: copy("itertools.takewhile(lambda _: True, EACH)", "iterator"),
    tee: copy("itertools.tee(EACH)[0]", "iterator"),
    zip_longest: read("[*itertools.zip_longest(EACH)][-1][0]"),
  },
  copy: { Error: none, copy: copy("copy.copy(X)"), deepcopy: copy("copy.deepcopy(X)"), replace: none },
  functools: {
    ...Object.fromEntries(
      (
        "WRAPPER_ASSIGNMENTS WRAPPER_UPDATES cached_property partialmethod singledispatch singledispatchmethod " +
        "total_ordering update_wrapper wraps"
      )
        .split(" ")
        .map((name) => [name, none]),
    ),
    cache: copy("functools.cache(lambda: X)()"),
    cmp_to_key: copy("sorted(EACH, key=functools.cmp_to_key(lambda *_: 0))", "list"),
    lru_cache: copy("functools.lru_cache(lambda: X)()"),
    partial: copy("functools.partial(list, EACH)()", "list"),
    reduce: read("functools.reduce(lambda _, each: each, EACH)"),
  },
};

/** The operators that can stand before the `=` of a write, by their names in the module `ast`. */
export const OPERATORS = {
  Add: "+",
  Sub: "-",
  Mult: "*",
  MatMult: "@",
  Div: "/",
  Mod: "%",
  Pow: "**",
  LShift: "<<",
  RShift: ">>",
  BitOr: "|",
  BitXor: "^",
  BitAnd: "&",
  FloorDiv: "//",
};
const IN_PLACE = {
  Add: "iadd",
  Sub: "isub",
  Mult: "imul",
  MatMult: "imatmul",
  Div: "itruediv",
  Mod: "imod",
  Pow: "ipow",
  LShift: "ilshift",
  RShift: "irshift",
  BitOr: "ior",
  BitXor: "ixor",
  BitAnd: "iand",
  FloorDiv: "ifloordiv",
};
/** Ways in which no text of the program has the name. */
const HIDDEN_WRITES = Object.fromEntries(
  Object.entries({
    "is set by a hidden name": ["setattr(IT, HID, NEW)"],
    "is set by a hidden name from the method of objects": ["object.__setattr__(IT, HID, NEW)"],
    "is set by a hidden name from its own method": ["IT.__setattr__(HID, NEW)"],
    "is set in the map by a hidden name": ["IT.__dict__[HID] = NEW"],
    "is put into the variables by a hidden name": ["vars(IT).update({HID: NEW})"],
    "is in another map": ["IT.__dict__ = {**IT.__dict__, HID: NEW}"],
    "is in a map with another name": ["held = IT.__dict__", "held[HID] = NEW"],
    "is set by a kept method": ["put = IT.__setattr__", "put(HID, NEW)"],
    "is set by arguments from a pair": ["setattr(IT, *(HID, NEW))"],
  }).map(([name, lines]) => [name, { isHidden: true, lines }]),
);
/** The same, but nothing connects the function with the object either. Only a class that does so to itself is followed. */
const HANDED_WRITES = Object.fromEntries(
  Object.entries({
    "is in a map that is asked for by its name": ["getattr(IT, '__dict__')[HID] = NEW"],
    "is set by a function with another name": ["put = setattr", "put(IT, HID, NEW)"],
    "is set by a partial function": ["functools.partial(setattr, IT)(HID, NEW)"],
    "is set by a function that is handed on": ["list(map(setattr, [IT], [HID], [NEW]))"],
    "is set by a hidden name from the method of the base": ["super().__setattr__(HID, NEW)"],
  }).map(([name, lines]) => [name, { isHidden: true, isHanded: true, lines }]),
);
/** Ways to give the attribute `near` of `IT` the value `NEW`. `own` is a method of the value that was there before. */
export const WRITES = {
  "is set": { lines: ["IT.near = NEW"] },
  "stands beside one that is set by its name": { lines: ["setattr(IT, 'other', NEW)"] },
  "is only read from the map": { lines: ["dict(IT.__dict__.items())"] },
  "is set with a type": { lines: ["IT.near: object = NEW"] },
  "is set with another": { lines: ["other = IT.near = NEW"] },
  "is one of a pair": { lines: ["other, IT.near = 1, NEW"] },
  "is one of a list": { lines: ["[IT.near, other] = NEW, 1"] },
  "is one in a pair of a pair": { lines: ["other, (IT.near, _) = 1, (NEW, 1)"] },
  "stands before a rest": { lines: ["IT.near, *other = NEW, 1, 2"] },
  "takes the rest": { lines: ["*IT.near, other = NEW, 1", "IT.near = IT.near[0]"] },
  "is the name of a loop": { lines: ["for IT.near in [NEW]:", "    pass"] },
  "is a name of a loop": { lines: ["for _, IT.near in [(1, NEW)]:", "    pass"] },
  "is the name of a comprehension": { lines: ["[0 for IT.near in [NEW]]"] },
  "is a name of a comprehension": { lines: ["{0 for _, IT.near in [(1, NEW)]}"] },
  "is what a block opens": { lines: ["with nullcontext(NEW) as IT.near:", "    pass"] },
  "is one of what a block opens": { lines: ["with nullcontext((1, NEW)) as (_, IT.near):", "    pass"] },
  "is deleted": { lines: ["type(IT).near = NEW", "vars(IT).pop('near', None)", "IT.near = 1", "del IT.near"] },
  "is deleted by its name": {
    lines: ["type(IT).near = NEW", "vars(IT).pop('near', None)", "IT.near = 1", "delattr(IT, 'near')"],
  },
  "is set by its name": { lines: ["setattr(IT, 'near', NEW)"] },
  "is set by a name from a list": { lines: ["for each in ['near']:", "    setattr(IT, each, NEW)"] },
  "is set by a name from a label": {
    lines: ["for each, new in dict(near=NEW).items():", "    setattr(IT, each, new)"],
  },
  "is set by the method of objects": { lines: ["object.__setattr__(IT, 'near', NEW)"] },
  "is set by its own method": { lines: ["IT.__setattr__('near', NEW)"] },
  "is set in the map": { lines: ["IT.__dict__['near'] = NEW"] },
  "is set in the variables": { lines: ["vars(IT)['near'] = NEW"] },
  "is put into the map": { lines: ["IT.__dict__.update(near=NEW)"] },
  "is put into the map as a key": { lines: ["IT.__dict__.update({'near': NEW})"] },
  "is joined to the map": { lines: ["IT.__dict__ |= {'near': NEW}"] },
  ...Object.fromEntries(
    Object.entries(OPERATORS).map(([name, sign]) => [
      `is changed with ${name}`,
      { own: `__${IN_PLACE[name]}__`, lines: [`IT.near ${sign}= 1`] },
    ]),
  ),
  "is changed by its other operator": { own: "__add__", lines: ["IT.near += 1"] },
  ...HIDDEN_WRITES,
  ...HANDED_WRITES,
};

/** What a container holds first, and what code puts there later. */
const VALUES = {
  "an instance": { old: "Owner()", next: "Rival()" },
  "a class": { old: "Owner", next: "Rival", isStatic: true },
  "an instance with a base": { old: "Below()", next: "Rival()" },
  "an instance from another file": { old: "Owner()", next: "Rival()", isApart: true },
  "a pair with an instance": { old: "(1, Owner())", next: "(1, Rival())", inside: "[1]" },
};
/** Expressions that give the very container that they got. */
const HANDED = {
  "as a default for a map": '{}.setdefault("b", MADE)',
  "as a default of get": '{}.get("b", MADE)',
  "as a default of pop": '{}.pop("b", MADE)',
  "as a default of next": "next(iter(()), MADE)",
  "as a default of getattr": 'getattr(None, "b", MADE)',
  "in a tuple": "(MADE,)[0]",
  "in a pair": "(1, MADE)[1]",
  "in a list": "[MADE][0]",
  "in a map": '{"b": MADE}["b"]',
  "in a list of a list": "[[MADE]][0][0]",
  "from a comprehension": "[MADE for _ in range(1)][0]",
  "from a generator": "next(MADE for _ in range(1))",
  "from a function without a name": "(lambda: MADE)()",
  "from a chosen value": "(MADE if len([1]) else None)",
  "from one or the other": "(None or MADE)",
  "with a name inside": "(kept := MADE)",
  "from the longest": "max([MADE], key=len)",
  "from a cast": "cast(object, MADE)",
  "from a copy of a pair": "copy.copy((1, MADE))[1]",
  "from a deep copy of a pair": "copy.deepcopy((1, MADE))[1]",
  "from a class": 'type("Made", (), {"near": MADE}).near',
  "from a partial": "functools.partial(lambda each: each, MADE)()",
};
/** Other ways to the container that is made for `MADE`: one that code changes, and one that it reads. */
const REACHED = {
  "in a kept list": { lines: ["box = [MADE]"], by: "box[0]" },
  "in a kept pair": { lines: ["box = (1, MADE)"], by: "box[1]" },
  "in a kept map": { lines: ['box = {"b": MADE}'], by: 'box["b"]' },
  "in a kept map with defaults": { lines: ["box = defaultdict(lambda: MADE)"], by: 'box["b"]' },
  "in a kept list of a list": { lines: ["box = [[MADE]]"], by: "box[0][0]" },
  "in a kept namespace": { lines: ["box = SimpleNamespace(near=MADE)"], by: "box.near" },
  "in a class": { lines: ["class Box:", "    near = MADE"], by: "Box.near" },
  "in a value of a class": {
    lines: ["class Box:", "    def __init__(self):", "        self.near = MADE", "box = Box()"],
    by: "box.near",
  },
  "changed under its first name": { lines: ["first = MADE", "rows = first"], by: "first", read: "rows" },
  "changed under its second name": { lines: ["rows = MADE", "second = rows"], by: "second", read: "rows" },
  "changed inside of a list": { lines: ["rows = MADE", "box = [rows]"], by: "box[0]", read: "rows" },
  "changed outside of a list": { lines: ["rows = MADE", "box = [rows]"], by: "rows", read: "box[0]" },
  "named by a loop": { lines: ["for rows in [MADE]:", "    pass"] },
  "named by a loop over a map": { lines: ['for _, rows in {"b": MADE}.items():', "    pass"] },
  "named by a block": { lines: ["with nullcontext(MADE) as rows:", "    pass"] },
  "named by a pattern": { lines: ["match (1, MADE):", "    case (_, rows):", "        pass"] },
  "one of several names": { lines: ["rows, other = MADE, 1"] },
  "before a rest": { lines: ["rows, *other = [MADE, 1, 2]"] },
  "given with others": { lines: ["other = rows = MADE"], by: "other", read: "rows" },
  "handed through a function": { lines: ["def give(it):", "    return it", "rows = give(MADE)"] },
  "a default of a parameter": { lines: ["def give(it=MADE):", "    return it", "rows = give()"] },
  "made by a function": { lines: ["def give():", "    it = MADE", "    return it", "rows = give()"] },
  "made by a generator": { lines: ["def give():", "    yield MADE", "rows = next(give())"] },
  "kept by a cache": {
    lines: ["@functools.lru_cache", "def give():", "    return MADE"],
    by: "give()",
  },
};
const PLACES = {
  "in the file": (lines) => lines,
  "in a function": (lines, define) => [...define("def run()", lines), "run()"],
};
const IMPORTS = [
  "import copy, functools, itertools",
  "from collections import ChainMap, Counter, OrderedDict, defaultdict, deque",
  "from contextlib import nullcontext",
  "from types import SimpleNamespace",
  "from typing import cast",
];

/** The forms of some methods or functions, each with a name of its own. */
const formsOf = (table, prefix) =>
  Object.entries(table).flatMap(([name, forms]) =>
    [forms].flat().map((form, at) => ({ ...form, name: `${prefix}.${name}${at ? ` ${at + 1}` : ""}` })),
  );
const FUNCTION_FORMS = Object.entries(FUNCTIONS).flatMap(([module, table]) => formsOf(table, module));
const FORMS = Object.fromEntries(Object.entries(KINDS).map(([kind, { methods }]) => [kind, formsOf(methods, kind)]));
const formsFor = (kind, as) => [...FORMS[kind], ...FUNCTION_FORMS].filter((form) => form.as === as);
const ofKind = (kind, as) => FORMS[kind].filter((form) => form.as === as);

/** What `run-python.py` compares with the running Python. */
export const LISTED = {
  kinds: Object.fromEntries(
    Object.entries(KINDS)
      .filter(([kind, { made }]) => made && kind !== "tuple")
      .map(([kind, { methods }]) => [kind, Object.keys(methods)]),
  ),
  modules: Object.fromEntries(Object.entries(FUNCTIONS).map(([module, table]) => [module, Object.keys(table)])),
  operators: Object.keys(OPERATORS),
  special: SPECIAL,
};

/** A choice that only the name of a program decides, so that no form always meets the same one. */
function chosen(table, id) {
  const sum = [...id].reduce((all, letter) => Math.imul(all ^ letter.charCodeAt(0), 16777619) >>> 0, 2166136261);
  const entries = Object.entries(table);
  return entries[(sum >>> 7) % entries.length];
}

/** The code of a form for the container `name`, which is of a kind and gets values of `next`. */
const applied = (code, kind, name, { old, next }) =>
  code
    .replace(/\bEACH\b/g, KINDS[kind].each)
    .replace(/\bX\b/g, name)
    .replace(/\bNEW\b/g, next)
    .replace(/\bOLD\b/g, old)
    .replace(/\bOLD_CLASS\b/g, "Owner");

/** Programs that copy, change and read a container, with some of the other forms in between. */
function* containerPrograms({ program, define }) {
  const make = (id, lines) => {
    const [value, held] = chosen(VALUES, id.join());
    const [place, placed] = chosen(PLACES, `${id.join()}?`);
    const body = (worth) =>
      held.isStatic
        ? ["@staticmethod", ...define("def fee()", [`return ${worth}`])]
        : define("def fee(self)", [`return ${worth}`]);
    const classes = [
      ...define("class Owner", body(7)),
      ...define("class Rival", body(20)),
      ...define("class Below(Owner)", []),
    ];
    const main = [...IMPORTS, ...(held.isApart ? ["from kit import Owner, Rival"] : classes)];
    main.push(...placed(lines(held), define));
    return program([...id, value, place], { main, kit: held.isApart && classes }, ["price"]);
  };
  const reading = ({ lines }, kind, name, held) => {
    const code = lines.map((line) => applied(line, kind, name, held));
    const fee = `${held.inside ?? ""}.fee()`;
    if (!lines.at(-1).includes("FEE")) return [`print((${code[0]})${fee})`];
    return code.map((line) => line.replaceAll(".FEE", fee));
  };
  const changing = ({ lines }, kind, name, held) => lines.map((line) => applied(line, kind, name, held));
  const made = (kind, held) => applied(KINDS[kind].made, kind, "X", held);

  for (const kind of Object.keys(KINDS).filter((each) => KINDS[each].made)) {
    const [changes, reads] = [ofKind(kind, "change"), formsFor(kind, "read")];
    const asked = formsFor(kind, "ask");
    let asks = 0;
    for (const [at, changed] of [undefined, ...changes].entries()) {
      for (const [turn, used] of reads.entries()) {
        // Nothing else happens to it, or it is asked for something first. What nothing can change has few programs.
        const isAsked = !changes.length || (at + turn) % 3 === 0;
        const between = asked.length && isAsked ? asked[asks++ % asked.length] : undefined;
        const id = [changed?.name ?? `${kind} left alone`, ...(between ? [between.name] : []), used.name];
        yield make(id, (held) => [
          `rows = ${made(kind, held)}`,
          ...(changed ? changing(changed, kind, "rows", held) : []),
          ...(between ? changing(between, kind, "rows", held) : []),
          ...reading(used, kind, "rows", held),
        ]);
      }
    }
    const [loop] = reads.filter(({ lines }) => lines.length > 1);
    for (const [handed, code] of Object.entries(HANDED)) {
      for (const changed of changes) {
        yield make([kind, handed, changed.name, loop.name], (held) => [
          `rows = ${code.replace("MADE", made(kind, held))}`,
          ...changing(changed, kind, "rows", held),
          ...reading(loop, kind, "rows", held),
        ]);
      }
    }
    for (const [reached, { lines, by = "rows", read = by }] of Object.entries(REACHED)) {
      for (const changed of changes) {
        yield make([kind, reached, changed.name, loop.name], (held) => [
          ...lines.map((line) => line.replace("MADE", made(kind, held))),
          ...changing(changed, kind, by, held),
          ...reading(loop, kind, read, held),
        ]);
      }
    }
    for (const copied of formsFor(kind, "copy")) {
      const to = copied.to ?? kind;
      const later = ofKind(to, "change");
      const copyOf = (name, held) => `more = ${applied(copied.code, kind, name, held)}`;
      const [again] = formsFor(to, "read").filter(({ lines }) => lines.length > 1);
      for (const changed of later) {
        yield make([kind, copied.name, "of the one just made", changed.name, again.name], (held) => [
          copyOf(`(${made(kind, held)})`, held),
          ...changing(changed, to, "more", held),
          ...reading(again, to, "more", held),
        ]);
      }
      const changesBefore = changes.length ? changes : [undefined];
      for (const [turn, used] of formsFor(to, "read").entries()) {
        const before = changesBefore[turn % changesBefore.length];
        const after = later[turn % Math.max(1, later.length)];
        for (const [when, first, last] of [
          ["changed before", before, undefined],
          ["changed later", undefined, after],
        ]) {
          yield make(
            [kind, copied.name, first || last ? `${when}: ${(first ?? last).name}` : `not ${when}`, used.name],
            (held) => [
              `rows = ${made(kind, held)}`,
              ...(first ? changing(first, kind, "rows", held) : []),
              copyOf("rows", held),
              ...(last ? changing(last, to, "more", held) : []),
              ...reading(used, to, "more", held),
            ],
          );
        }
        if (later.length || !before) continue;
        yield make([kind, copied.name, `source changed later: ${before.name}`, used.name], (held) => [
          `rows = ${made(kind, held)}`,
          copyOf("rows", held),
          ...changing(before, kind, "rows", held),
          ...reading(used, to, "more", held),
        ]);
      }
    }
  }
}

/** Where a class has the attribute `near`, and what a call of the class takes. */
const inInit = (define, line, given = "") => define(`def __init__(self${given})`, [line]);
const NEAR = {
  "attribute from __init__": {
    owner: (define, own) => define("class Holder", [...inInit(define, "self.near = Owner()"), ...own]),
  },
  "attribute of the class": {
    isOfClass: true,
    owner: (define, own) => define("class Holder", ["near = Owner()", ...own]),
  },
  "attribute from a base": {
    owner: (define, own) => [
      ...define("class Root", inInit(define, "self.near = Owner()")),
      ...define("class Holder(Root)", own),
    ],
  },
  "attribute of a base class": {
    isOfClass: true,
    owner: (define, own) => [...define("class Root", ["near = Owner()"]), ...define("class Holder(Root)", own)],
  },
  "attribute from a parameter": {
    given: "Owner()",
    owner: (define, own) => define("class Holder", [...inInit(define, "self.near = near", ", near: Owner"), ...own]),
  },
  "attribute from a parameter or a new one": {
    owner: (define, own) =>
      define("class Holder", [
        ...inInit(define, "self.near = near or Owner()", ", near: 'Owner | None' = None"),
        ...own,
      ]),
  },
  "attribute from a function with a type": {
    owner: (define, own) => [
      ...define("def made() -> Owner", ["return Owner()"]),
      ...define("class Holder", [...inInit(define, "self.near = made()"), ...own]),
    ],
  },
  "attribute that is None at first": {
    owner: (define, own) =>
      define("class Holder", [
        ...inInit(define, "self.near = None"),
        ...define("def open(self) -> 'Holder'", ["self.near = Owner()", "return self"]),
        ...own,
      ]),
    opened: ".open()",
  },
  "attribute that is None in the class": {
    owner: (define, own) => define("class Holder", ["near = None", ...inInit(define, "self.near = Owner()"), ...own]),
  },
  "attribute that is a number at first": {
    owner: (define, own) =>
      define("class Holder", [
        "near = 0",
        ...define("def open(self) -> 'Holder'", ["self.near = Owner()", "return self"]),
        ...own,
      ]),
    opened: ".open()",
  },
  "attribute that is None in a base": {
    owner: (define, own) => [
      ...define("class Root", ["near = None", ...own]),
      ...define("class Holder(Root)", inInit(define, "self.near = Owner()")),
    ],
  },
  // The class only says that there is one, and somebody else has to give it a value.
  "attribute that is only None": {
    owner: (define, own) => define("class Holder", [...inInit(define, "self.near = None"), ...own]),
  },
  "attribute that is only None in the class": {
    isOfClass: true,
    owner: (define, own) => define("class Holder", ["near = None", ...own]),
  },
  "attribute from a parameter that is None": {
    owner: (define, own) => define("class Holder", [...inInit(define, "self.near = near", ", near=None"), ...own]),
  },
  "attribute that is only a number": {
    owner: (define, own) => define("class Holder", [...inInit(define, "self.near = 0"), ...own]),
  },
  "attribute that is only an empty list": {
    owner: (define, own) => define("class Holder", [...inInit(define, "self.near = []"), ...own]),
  },
  "attribute with a type that is None at first": {
    owner: (define, own) => define("class Holder", [...inInit(define, "self.near: 'Rival | None' = None"), ...own]),
  },
};
/** Classes that have nothing to do with it and use the same name for something else. */
const STRANGERS = {
  "nobody else has one": () => [],
  "an unrelated class has one": (define) => define("class Stranger", inInit(define, "self.near = Rival()")),
  "a class below has another one": (define) =>
    define("class Lower(Holder)", define("def __init__(self)", ["super().__init__(*GIVEN)", "self.near = Rival()"])),
  "a class below the one below has another one": (define) => [
    ...define("class Middle(Holder)", []),
    ...define("class Lower(Middle)", define("def __init__(self)", ["super().__init__(*GIVEN)", "self.near = Rival()"])),
  ],
  "a class below has another one from the class": (define) => define("class Lower(Holder)", ["near = Rival()"]),
  "a class below sets it from its own class": (define) =>
    define("class Lower(Holder)", [
      "@classmethod",
      ...define("def tune(cls)", ["cls.near = Rival()", "return cls(*GIVEN)"]),
    ]),
  "a class below has a property": (define) =>
    define("class Lower(Holder)", [
      "@property",
      ...define("def near(self)", ["return Rival()"]),
      "@near.setter",
      ...define("def near(self, _)", []),
    ]),
};
/** Who writes it, by the name `it`, and what is written around that. */
const WRITERS = {
  "from outside": { target: "it" },
  "in a function": { target: "it", in: "a function", isAnybody: true },
  "in a function with a type": { target: "it", in: "a function", type: ": Holder" },
  "in a loop": { target: "each", in: "a loop" },
  "in a method": { target: "self", in: "Holder" },
  "in a method below": { target: "self", in: "Below", base: "Holder" },
  "in a method of another base": { target: "self", in: "Mixed" },
  "in another file": { target: "it", in: "a file", isAnybody: true },
  "on the class": { target: "Holder", isOnClass: true },
  "by the name of the class in a method": { target: "Holder", in: "Holder", isOnClass: true },
};
const NEAR_READ = {
  directly: ["print(it.near.fee())"],
  "in a method": ["print(it.of())"],
  "by another name": ["near = it.near", "print(near.fee())"],
};

/** The classes with `fee`, and another method that some ways to write ask for. */
const owners = (define, own) => [
  ...define("class Owner", [
    ...define("def fee(self)", ["return 7"]),
    ...(own ? define(`def ${own}(self, _)`, ["return Rival()"]) : []),
  ]),
  ...define("class Rival", define("def fee(self)", ["return 20"])),
];

/** Programs that give an attribute a value in every way that Python has, and read it afterwards. */
function* attributePrograms({ program, define }) {
  const imports = ["import functools", "from contextlib import nullcontext"];
  const of = define("def of(self)", ["return self.near.fee()"]);
  /** How the program comes to the lines that write. */
  const used = (around, code) => {
    if (!around) return code;
    if (around === "a loop") return define("for each in [it]", code);
    return ["a function", "a file"].includes(around) ? ["change(it)"] : ["it.change()"];
  };
  for (const [near, { owner, isOfClass, given = "", opened = "" }] of Object.entries(NEAR)) {
    for (const [written, { own, lines, isHidden, isHanded }] of Object.entries(WRITES)) {
      for (const [writer, { target, in: around, base, isOnClass, type = "", isAnybody }] of Object.entries(WRITERS)) {
        if ((isOnClass && !isOfClass) || (isHidden && isAnybody) || (isHanded && target !== "self")) continue;
        const code = lines.map((line) =>
          line
            .replace(/\bIT\b/g, target)
            .replace(/\bNEW\b/g, "Rival()")
            .replace("HID", HIDDEN),
        );
        const change = define(`def change(${target === "Holder" ? "self" : target}${type})`, code);
        const isApart = around === "a file";
        const main = [
          ...imports,
          ...(isApart ? ["from kit import Owner, Rival", "from other import change"] : owners(define, own)),
          ...owner(define, [...of, ...(around === "Holder" ? change : [])]),
          ...(around === "Below" ? define(`class Below(${base})`, change) : []),
          ...(around === "Mixed"
            ? [...define("class Mixed", change), ...define("class Below(Mixed, Holder)", [])]
            : []),
          ...(around === "a function" ? change : []),
          `it = ${["Below", "Mixed"].includes(around) ? "Below" : "Holder"}(${given})${opened}`,
          ...used(around, code),
        ];
        for (const [read, reading] of Object.entries(NEAR_READ)) {
          const files = {
            main: [...main, ...reading],
            kit: isApart && owners(define, own),
            other: isApart && [...imports, "from kit import Rival", ...change],
          };
          yield program([near, written, writer, `read ${read}`], files, ["price"]);
        }
      }
    }
    // A base that the engine cannot see can set it as well.
    const above = owner(define, of).map((line) => line.replace(/^class (Holder|Root):/, "class $1(far.Base):"));
    const outside = {
      "far.py": `${define("class Base", define("def tune(self, it)", ["self.near = it"])).join("\n")}\n`,
    };
    for (const [read, reading] of Object.entries(NEAR_READ)) {
      const uses = [`it = Holder(${given})${opened}`, "it.tune(Rival())", ...reading];
      const main = ["import far", ...owners(define), ...above, ...uses];
      yield { ...program([near, "is set by a base of another package", `read ${read}`], { main }, ["price"]), outside };
    }
    // Nobody writes it from outside, and other classes have one of the name.
    for (const [stranger, others] of Object.entries(STRANGERS)) {
      const holder = owner(define, of);
      const strange = others(define).map((line) => line.replace("*GIVEN", given));
      const name = /^class (Stranger|Lower)/.exec(strange.findLast((line) => line.startsWith("class ")) ?? "")?.[1];
      const other = name === "Lower" ? `Lower(${given})` : "Stranger()";
      const isTuned = strange.some((line) => line.includes("def tune"));
      const beside = name ? [`other = ${isTuned ? "Lower.tune()" : other}`, "print(other.near.fee())"] : [];
      const asks = name === "Lower" ? ["print(other.of())"] : [];
      for (const [read, reading] of Object.entries(NEAR_READ)) {
        const uses = [`it = Holder(${given})${opened}`, ...reading, ...beside, ...asks];
        const here = [...owners(define), ...holder, ...strange, ...uses];
        yield program([near, stranger, `read ${read}`, "in one file"], { main: here }, ["price"]);
        const apart = {
          main: ["from kit import Holder, Owner, Rival", ...(name ? [`from other import ${name}`] : []), ...uses],
          kit: [...owners(define), ...holder],
          other: name && ["from kit import Holder, Owner, Rival", ...strange],
        };
        yield program([near, stranger, `read ${read}`, "in several files"], apart, ["price"]);
      }
    }
  }
}

/** Who gives the variable of a module another value. */
const MODULE_WRITERS = {
  "of a module, from outside": {},
  "of a module, in a function": { around: "main" },
  "of a module, in another file": { around: "other" },
  "of a module, by the module": { around: "kit" },
};
/** What the module says first about the variable. With `None`, somebody else has to give it a value. */
const MODULE_STARTS = { "": "near = Owner()", "variable that is only None": "near = None" };
const MODULE_READ = {
  "read behind the module": ["print(kit.near.fee())"],
  "read in the module": ["print(kit.of())"],
  "read as an import": ["from kit import near", "print(near.fee())"],
};

/** The same for a variable of a module. What code puts into its `__dict__` is not followed. */
function* modulePrograms({ program, define }) {
  const isFollowed = ({ lines, isHidden }) => !isHidden && !/__|vars|setattr\(IT, each/.test(lines.join(" "));
  const followed = Object.entries(WRITES).filter(([, form]) => isFollowed(form));
  for (const [written, { own, lines }] of followed) {
    for (const [writer, { around }] of Object.entries(MODULE_WRITERS)) {
      const isInside = around === "kit";
      if (isInside && lines.some((line) => /IT(?!\.near)/.test(line))) continue;
      const code = lines.map((line) => line.replaceAll(isInside ? "IT.near" : /\bIT\b/g, isInside ? "near" : "kit"));
      const inKit = code.map((line) => line.replace(/\bNEW\b/g, "Rival()"));
      const change = define("def change()", [...(isInside ? ["global near"] : []), ...inKit]);
      const imports = ["from contextlib import nullcontext"];
      const takes = ["import kit", "from kit import Rival"];
      const kit = [
        ...imports,
        ...define("class Owner", [
          ...define("def fee(self)", ["return 7"]),
          ...(own ? define(`def ${own}(self, _)`, ["return Rival()"]) : []),
        ]),
        ...define("class Rival", define("def fee(self)", ["return 20"])),
        "START",
        ...define("def of()", ["return near.fee()"]),
        ...(isInside ? change : []),
      ];
      const does = {
        main: [...change, "change()"],
        other: ["from other import change", "change()"],
        kit: ["kit.change()"],
      };
      for (const [start, first] of Object.entries(MODULE_STARTS)) {
        for (const [read, reading] of Object.entries(MODULE_READ)) {
          const files = {
            main: [...imports, ...takes, ...(around ? does[around] : inKit), ...reading],
            kit: kit.map((line) => (line === "START" ? first : line)),
            other: around === "other" && [...imports, ...takes, ...change],
          };
          yield program(["attribute", written, writer, read, start].filter(Boolean), files, ["price"]);
        }
      }
    }
  }
}

export function* libraryPrograms(tools) {
  yield* containerPrograms(tools);
  yield* attributePrograms(tools);
  yield* modulePrograms(tools);
  yield* specialPrograms(tools, owners, NEAR_READ);
}

/** The forms of the tables that no program with these names has. */
export function unusedForms(ids) {
  const used = new Set([...ids].flatMap((id) => id.split(" | ").map((part) => part.replace(/^[^.]*: /, ""))));
  const all = [...Object.values(FORMS).flat(), ...FUNCTION_FORMS].map(({ name }) => name);
  return [
    ...new Set([
      ...all,
      ...hooks,
      ...[HANDED, REACHED, NEAR, STRANGERS, WRITES, WRITERS, MODULE_WRITERS].flatMap(Object.keys),
      ...Object.keys(MODULE_STARTS).filter(Boolean),
    ]),
  ].filter((name) => !used.has(name) && !used.has(name.replace(/^view\./, "")));
}
