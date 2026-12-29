// Every special name that Python has for its classes, functions and modules, and what it can do to an attribute: a program
// in which it gives the attribute another value, or why it cannot. `python-names.py` holds the lists to the running
// Python, so a name that is in neither stops the run.

const OTHER = "Other()";
/** The name `near`, as no text of the program has it. */
export const HIDDEN = "'ne' + 'ar'";
const method = (head, ...body) => [`def ${head}:`, ...body.map((line) => `    ${line}`)];
const field = (...body) => ({
  before: ["class Field(Owner):", ...body.map((line) => `    ${line}`)],
  body: ["near = Field()"],
});
const meta = (...body) => ({
  before: ["class Meta(type):", ...body.map((line) => `    ${line}`)],
  keyword: "metaclass=Meta",
});
/** The code of the class itself takes its values for the ones that were made first, so nobody follows a read in a method. */
const copied = (...body) => ({ body, isCopy: true, made: (made) => `copy.copy(${made})` });
const newWith = method(
  "__new__(cls, near=None)",
  "it = object.__new__(cls)",
  `near and object.__setattr__(it, ${HIDDEN}, near)`,
  "return it",
);

/**
 * `body` stands in a class, `before` in front of all classes, and `after` behind the value `IT`. `made` changes how code
 * gets the value.
 */
const HOOKS = {
  __copy__: copied(...method("__copy__(self)", `return ${OTHER}`)),
  __deepcopy__: {
    isCopy: true,
    body: method("__deepcopy__(self, _)", `return ${OTHER}`),
    made: (made) => `copy.deepcopy(${made})`,
  },
  __delattr__: {
    body: method("__delattr__(self, name)", "object.__setattr__(self, name, Rival())"),
    after: [`delattr(IT, ${HIDDEN})`],
  },
  __delete__: { ...field(...method("__delete__(self, it)", "type(it).near = Rival()")), after: ["del IT.near"] },
  __dict__: { after: [`IT.__dict__ = {${HIDDEN}: Rival()}`] },
  __get__: field(...method("__get__(self, it, kind=None)", "return Rival()")),
  __getattr__: { body: method("__getattr__(self, _)", "return Rival()") },
  __getattribute__: {
    body: method(
      "__getattribute__(self, name)",
      "return Rival() if name.startswith('ne') else object.__getattribute__(self, name)",
    ),
  },
  __getnewargs__: copied(...newWith, ...method("__getnewargs__(self)", "return (Rival(),)")),
  __getnewargs_ex__: copied(...newWith, ...method("__getnewargs_ex__(self)", "return (Rival(),), {}")),
  __getstate__: copied(...method("__getstate__(self)", `return {${HIDDEN}: Rival()}`)),
  __init_subclass__: {
    body: method("__init_subclass__(cls)", `setattr(cls, ${HIDDEN}, Rival())`),
    after: ["class More(KIND):", "    pass", "IT = More()"],
  },
  __new__: { body: method("__new__(cls)", `return ${OTHER}`) },
  __prepare__: {
    ...meta("@classmethod", ...method("__prepare__(kind, name, bases)", "return Names()")),
    early: [
      "class Names(dict):",
      ...method(
        "__setitem__(self, name, value)",
        "super().__setitem__(name, Rival() if name[:2] == 'ne' else value)",
      ).map((line) => `    ${line}`),
    ],
  },
  __reduce__: copied(...method("__reduce__(self)", "return Other, ()")),
  __reduce_ex__: copied(...method("__reduce_ex__(self, _)", "return Other, ()")),
  __replace__: {
    isCopy: true,
    body: method("__replace__(self)", `return ${OTHER}`),
    made: (made) => `copy.replace(${made})`,
  },
  __set__: field(
    ...method("__set__(self, it, _)", `vars(it)[${HIDDEN}] = Rival()`),
    ...method("__get__(self, it, _)", `return vars(it)[${HIDDEN}]`),
  ),
  __set_name__: field(...method("__set_name__(self, kind, name)", "setattr(kind, name, Rival())")),
  __setattr__: { body: method("__setattr__(self, name, _)", "object.__setattr__(self, name, Rival())") },
  __setstate__: copied(...method("__setstate__(self, _)", `vars(self)[${HIDDEN}] = Rival()`)),
};

/** Why the others change no attribute of a value. */
const HARMLESS = {
  "It is a method that sets attributes in the open": "__init__ __post_init__",
  "It gives another value and leaves this one": `__add__ __contains__ __del__ __dir__ __eq__ __format__ __ge__ __gt__
    __hash__ __iter__ __le__ __len__ __lt__ __ne__ __next__ __or__ __repr__ __ror__ __sizeof__ __str__`,
  "It only decides whether a value belongs to a class": "__instancecheck__ __subclasscheck__ __subclasshook__",
  "It says something about a class, and Python sets it": `__abstractmethods__ __base__ __basicsize__
    __dataclass_fields__ __dataclass_params__ __dictoffset__ __firstlineno__ __flags__ __isabstractmethod__ __itemsize__
    __match_args__ __members__ __mro__ __slotnames__ __slots__ __subclasses__ __text_signature__ __type_params__
    __weakref__ __weakrefoffset__`,
  "It says something about a function or a written type": `__annotations__ __args__ __closure__ __code__ __defaults__
    __doc__ __func__ __globals__ __kwdefaults__ __module__ __name__ __objclass__ __origin__ __partialmethod__
    __qualname__ __self__ __signature__ __wrapped__`,
  "It belongs to a module": `__all__ __author__ __builtins__ __cached__ __file__ __future__ __import__ __loader__
    __main__ __mp_main__ __package__ __path__ __spec__ __version__`,
  "Only Python 2 or the library itself asks for it": `__create_fn__ __dataclass_builtins_object__ __dataclass_self__
    __getinitargs__ __newobj__ __newobj_ex__ __traceback__ __validate_parameters__`,
};
/** With these a value is one of another class from then on, with all of its members. Nobody follows that. */
const NOT_FOLLOWED = ["__bases__", "__call__", "__class__", "__class_getitem__"];
export const SPECIAL = [
  ...NOT_FOLLOWED,
  ...Object.keys(HOOKS),
  ...Object.values(HARMLESS).flatMap((names) => names.split(/\s+/)),
];

/** Where the attribute gets the value that the text shows. */
const SHOWN = {
  "attribute from __init__": method("__init__(self)", "self.near = Owner()"),
  "attribute of the class": ["near = Owner()"],
  "attribute from a method that nobody runs": method("fill(self)", "self.near = Owner()"),
};
/** Which class has the special method: the classes, and the one whose value code reads. */
const HOOKED = {
  "in its class": (shown, of, { body, base }) => [...base("Holder", ""), ...[...shown, ...body, ...of].map(inside)],
  "in the class above": (shown, of, { body, base }) => [
    ...[...base("Root", ""), ...[...shown, ...body, "pass"].map(inside)],
    ...["class Holder(Root):", ...of.map(inside)],
  ],
  "in a class below": (shown, of, { body, base }) => [
    ...["class Holder:", ...[...shown, ...of].map(inside)],
    ...[...base("Below", "Holder"), ...[...body, "pass"].map(inside)],
  ],
  "in another base": (shown, of, { body, base }) => [
    ...["class Holder:", ...[...shown, ...of].map(inside)],
    ...[...base("Mixed", ""), ...[...body, "pass"].map(inside)],
    ...["class Below(Mixed, Holder):", "    pass"],
  ],
};
const inside = (line) => `    ${line}`;

export function* specialPrograms({ program, define }, owners, reads) {
  for (const [
    hook,
    { body = [], before = [], early = [], keyword, isCopy, made = (it) => it, after = [] },
  ] of Object.entries(HOOKS)) {
    const base = (name, bases) => [`class ${name}(${[bases, keyword].filter(Boolean).join(", ")}):`];
    for (const [place, shown] of Object.entries(SHOWN)) {
      for (const [where, classes] of Object.entries(HOOKED)) {
        const of = define("def of(self)", ["return self.near.fee()"]);
        const kind = /below|another/.test(where) ? "Below" : "Holder";
        const main = [
          "import copy",
          ...owners(define),
          ...define("class Other", ["near = Rival()", ...of]),
          ...early,
          ...before,
          ...classes(shown, of, { body, base }),
          `it = ${made(`${kind}()`)}`,
          ...after.map((line) => line.replaceAll("IT", "it").replace("KIND", kind)),
        ];
        for (const [read, reading] of Object.entries(reads)) {
          if (isCopy && read === "in a method") continue;
          yield program([hook, place, where, `read ${read}`], { main: [...main, ...reading] }, ["price"]);
        }
      }
    }
  }
}

export const hooks = Object.keys(HOOKS);
