//! One thing from several declarations, also where they stand in different files.

use std::collections::HashSet;

use tree_sitter::Node;

use super::support::{ask, everything, file_id, uses_of, Fixture};
use crate::engine::answers::{rename_references, Declared, DoubtKind, Purpose};
use crate::engine::facts::testing::{lower_ecma, with_table};
use crate::engine::facts::{Builder, DeclKind, Flags, Language};
use crate::engine::rules::{Relation, Rules, Sharing};

const USER: &str = "export interface User { id: number }\n";
const MORE: &str = "declare module \"./user\" {\n  interface User { extra: string }\n}\nexport {};\n";
const USE: &str = "import type { User } from \"./user\";\nexport const show = (user: User) => user.id + user.extra;\n";

/// Runs each state of a file, and compares it with an engine that never saw another one.
fn after_each(project: &mut Fixture, path: &str, texts: &[Option<&str>], mut look: impl FnMut(&Fixture)) {
    for text in texts {
        everything(&project.now());
        project.edit(path, *text);
        assert_eq!(everything(&project.now()), everything(&project.fresh()), "{path} {text:?}");
        look(project);
    }
}

/// Two blocks can add to one type through different modules. The order of the files decides whether the compiler makes one
/// type of both, so a reader of one block gets what goes through its module, and a doubt about the other block.
#[test]
fn blocks_for_two_modules_leave_a_doubt_for_a_reader() {
    let context = "export interface Vars { own: 1 }\nexport const all = {} as Vars\n";
    let index = "export type { Vars } from './context'\n";
    let user = "import type { Vars } from './index'\nexport const sum = (vars: Vars) => vars.one + vars.two\n";
    let [one, two] = [("./context", "one"), ("./index", "two")]
        .map(|(module, name)| format!("declare module '{module}' {{ interface Vars {{ {name}: 1 }} }}\nexport {{}}\n"));
    let files = [("context.ts", context), ("index.ts", index), ("one.ts", &one), ("two.ts", &two), ("use.ts", user)];
    let now = Fixture::new(&files).now();
    let uses = |path: &str, text: &str, purpose| uses_of(&now, path, text, "interface |Vars", purpose);
    let through_context = ["context.ts:2:26 Vars", "index.ts:1:15 Vars"];
    let through_index = ["use.ts:1:15 Vars", "use.ts:2:27 Vars"];
    let all = [through_context, through_index].concat();
    assert_eq!(uses("one.ts", &one, Purpose::Read), [&through_context[..], &["Linked two.ts:1:38 Vars"]].concat());
    assert_eq!(uses("two.ts", &two, Purpose::Read), [&through_index[..], &["Linked one.ts:1:40 Vars"]].concat());
    // The type itself has the uses of both, and an edit has to reach every part.
    assert_eq!(uses("context.ts", context, Purpose::Read), all);
    for (path, text) in [("context.ts", context), ("one.ts", &one), ("two.ts", &two)] {
        assert_eq!(uses(path, text, Purpose::Rename), all, "{path}");
    }
}

/// Each file can have a part of an enum, a namespace or a module that all of them see. A bare name in one part can mean a
/// member of another, but nothing says which files run in one program.
#[test]
fn a_bare_name_can_mean_a_member_of_a_part_in_another_file() {
    for (one, two) in [
        ("namespace Kit { export const |one = 1 }\n", "namespace Kit { export const two = one }\n"),
        ("namespace Kit { export type |one = 1 }\n", "const one = 5\nnamespace Kit { export type Two = one }\n"),
        ("enum Kit { |one = 1 }\n", "enum Kit { two = one }\n"),
        ("declare module 'kit' { const |one: 1 }\n", "declare module \"kit\" { type Two = typeof one }\n"),
        (
            "declare module 'kit' { namespace In { type |one = 1 } }\n",
            "declare module \"kit\" { namespace In { type Two = one } }\n",
        ),
        (
            "export {}\ndeclare global { namespace Kit { type |one = 1 } }\n",
            "declare namespace Kit { type Two = one }\n",
        ),
        (
            "namespace Kit { export namespace In { export const |one = 1 } }\n",
            "namespace Kit.In { export let two = one }\n",
        ),
    ] {
        let source = one.replace('|', "");
        let mut project = Fixture::new(&[("one.ts", &source), ("two.ts", two)]);
        let uses = |project: &Fixture| uses_of(&project.now(), "one.ts", &source, one, Purpose::Read);
        let doubts = |text: &str| {
            let (line, last) = text.lines().enumerate().last().unwrap();
            vec![format!("OpenUse(SeveralMembers) two.ts:{}:{} one", line + 1, last.rfind("one").unwrap() + 1)]
        };
        assert_eq!(uses(&project), doubts(two), "{one}");
        // A module keeps its own enums and namespaces for itself, but any file can add to a module by its name.
        let module = format!("export {{}}\n{two}");
        let of_module = if two.contains("\"kit\"") { doubts(&module) } else { Vec::new() };
        for (text, expected) in [(None, Vec::new()), (Some(two), doubts(two)), (Some(&module[..]), of_module)] {
            after_each(&mut project, "two.ts", &[text], |project| assert_eq!(uses(project), expected, "{text:?}"));
        }
    }
}

/// A namespace in a block for another module is a part of the one there, if there is any. Its bare names mean what that one
/// has, then what the module exports, and only then what the file with the block imports.
#[test]
fn a_namespace_in_a_block_sees_the_names_of_the_other_one() {
    let shop = "export namespace Shop { export type Cost = 1 }\nexport type Row = 2\n";
    for (space, name, expected) in [
        ("Shop", "Cost", "shop.ts:1:37 Cost"),
        ("Shop", "Row", "shop.ts:2:13 Row"),
        ("New", "Cost", "cost.ts:1:13 Cost"),
        ("New", "Row", "shop.ts:2:13 Row"),
        ("New", "Part", "more.ts:2:48 Part"),
        // Nobody knows what the namespace of a package has, or of a file that is not there.
        ("Shop } } declare module 'kit' { namespace Shop", "Cost", "cost.ts:1:13 Cost"),
        ("Shop } } declare module './lost' { namespace Shop", "Part", "Unresolved(UnknownReceiver)"),
    ] {
        let block =
            "import { Cost, Cost as Row } from './cost'\ndeclare module './shop' { namespace New { type Part = 3 }";
        let more = format!("{block} namespace {space} {{ type Line = {name} }} }}\n");
        let now = Fixture::new(&[("cost.ts", "export type Cost = 0\n"), ("more.ts", &more), ("shop.ts", shop)]).now();
        assert_eq!(ask(&now, "more.ts", &more, &format!("Line = |{name}")), [expected], "{more}");
    }
}

/// `declare module "./user"` adds to a type of another module. Whoever has a value of the type finds what it adds.
#[test]
fn a_block_adds_to_a_type_of_another_module() {
    let mut project = Fixture::new(&[("more.ts", MORE), ("other.ts", USER), ("use.ts", USE), ("user.ts", USER)]);
    let now = project.now();
    let extra = |project: &Fixture| ask(&project.now(), "use.ts", USE, "user.|extra").join(", ");
    assert_eq!(extra(&project), "more.ts:2:20 extra");
    for purpose in [Purpose::Read, Purpose::Rename] {
        assert_eq!(uses_of(&now, "more.ts", MORE, "|extra", purpose), ["use.ts:2:52 extra"], "{purpose:?}");
        for (path, text) in [("user.ts", USER), ("more.ts", MORE)] {
            let uses = uses_of(&now, path, text, "interface |User", purpose);
            assert_eq!(uses, ["use.ts:1:15 User", "use.ts:2:28 User"], "{purpose:?} from {path}");
        }
    }
    // The token declares a part first, and names what the part belongs to.
    assert_eq!(ask(&now, "more.ts", MORE, "interface |User"), ["more.ts:2:13 User", "user.ts:1:18 User"]);
    let edge = "more.ts:2:13 User Extends user.ts:1:18 User";
    assert!(!everything(&now).iter().any(|line| line == edge));
    // Neither token stands for two things that a rename would have to spell out.
    let more = file_id(&now, "more.ts");
    for decl in now.facts(more).unwrap().decls.ids() {
        let found = rename_references(&now, Declared { file: more, decl }, "other", 1);
        assert!(found.shorthands.is_empty(), "{:?}", found.shorthands);
    }
    // The other module has a type of the same name, which has nothing to do with this one.
    assert_eq!(uses_of(&now, "other.ts", USER, "interface |User", Purpose::Rename), [""; 0]);

    let (missing, unknown) = ("Unresolved(NoSuchMember)", "Ambiguous(SeveralMembers)");
    let to = |module: &str| MORE.replace("./user", module);
    let (other, lost, outside) = (to("./other"), to("./lost"), to("outside"));
    // Nobody knows to which type of the name a block for a lost module adds.
    let states = [(Some(&*other), missing), (Some(&*lost), unknown), (Some(&*outside), missing), (None, missing)];
    for (text, expected) in states {
        after_each(&mut project, "more.ts", &[text], |project| assert_eq!(extra(project), expected, "{text:?}"));
        after_each(&mut project, "more.ts", &[Some(MORE)], |project| assert_eq!(extra(project), "more.ts:2:20 extra"));
    }
    after_each(&mut project, "user.ts", &[None, Some("export class User { id = 1 }\n"), Some(USER)], |_| {});
    assert_eq!(extra(&project), "more.ts:2:20 extra");
}

/// What a block adds comes before what the type gets from others, and a block can bring along types of its own.
#[test]
fn a_block_brings_along_whatever_it_extends() {
    let user = "export interface User extends Base { id: number }\ninterface Base { label: 1; name: 1 }\n";
    let more = "interface Named { name: string; short: string }\ndeclare module './user' {\n  interface User extends Named { label: string; both: User['id'] }\n}\nexport {}\n";
    let user_of =
        "import type { User } from './user'\nexport const show = (user: User) => [user.label, user.name, user.short]\n";
    let now = Fixture::new(&[("more.ts", more), ("use.ts", user_of), ("user.ts", user)]).now();
    let at = |quote: &str| ask(&now, "use.ts", user_of, quote).join(", ");
    assert_eq!(at("user.|label"), "more.ts:3:34 label");
    assert_eq!(at("user.|name"), "user.ts:2:28 name");
    assert_eq!(at("user.|short"), "more.ts:1:33 short");
    // Inside of the block the name means the whole type as well.
    assert_eq!(ask(&now, "more.ts", more, "User['|id"), ["user.ts:1:38 id"]);
}

/// A namespace adds to what stands behind the name of a class, and an interface to its values.
#[test]
fn a_block_adds_to_one_side_of_a_class() {
    let kit = "export class Stream { run() {} }\n";
    let more = "declare module './kit' {\n  namespace Stream { const ajax: number }\n  interface Stream { tap(): void }\n}\nexport {}\n";
    let user =
        "import { Stream } from './kit'\nconst one = new Stream()\nStream.ajax\none.tap()\none.ajax\nStream.tap\none.run()\n";
    let now = Fixture::new(&[("kit.ts", kit), ("more.ts", more), ("use.ts", user)]).now();
    let at = |quote: &str| ask(&now, "use.ts", user, quote).join(", ");
    assert_eq!((at("Stream.|ajax"), at("one.|tap")), ("more.ts:2:28 ajax".into(), "more.ts:3:22 tap".into()));
    let missing = "Unresolved(NoSuchMember)";
    assert_eq!((at("one.|ajax"), at("Stream.|tap")), (missing.into(), missing.into()));
    assert_eq!(at("one.|run"), "kit.ts:1:23 run");
    let tokens = ["use.ts:1:10 Stream", "use.ts:2:17 Stream", "use.ts:3:1 Stream", "use.ts:6:1 Stream"];
    for (path, text, quote) in
        [("kit.ts", kit, "|Stream"), ("more.ts", more, "space |Stream"), ("more.ts", more, "face |Stream")]
    {
        assert_eq!(uses_of(&now, path, text, quote, Purpose::Read), tokens, "{quote}");
    }
}

/// A block can give a name of its module another meaning. Nobody follows that, so the uses are a doubt for both. A type that
/// nothing adds to leaves its name to a value of the platform.
#[test]
fn a_block_can_give_a_name_another_meaning() {
    let kit = "export namespace Kit { export type Row = 1 }\nexport class Box {}\nexport function make() {}\nexport type Date = 1\nexport namespace Own { export type Row = 1 }\n";
    let more = "declare module './kit' {\n  namespace Kit { const one: 1 }\n  namespace Box { type Wide = 1 }\n  namespace make { type Wide = 1 }\n  namespace Own { interface New {} interface New {} }\n}\nexport {}\n";
    let user = "import { Kit, Box, make, Date } from './kit'\nKit.one\nlet wide: Box.Wide, other: make.Wide, row: Kit.Row\nnew Date()\n";
    let mut project = Fixture::new(&[("kit.ts", kit), ("more.ts", more), ("use.ts", user)]);
    let now = project.now();
    for (quote, name, own, added) in [
        ("\n|Kit", " |Kit", "OpenUse(Unsupported) use.ts:2:1 Kit", "OpenUse(Unsupported) use.ts:2:1 Kit"),
        ("wide: |Box", " |Box", "Linked more.ts:3:13 Box", "OpenUse(Unsupported) use.ts:3:11 Box"),
        ("other: |make", " |make", "Linked more.ts:4:13 make", "OpenUse(Unsupported) use.ts:3:28 make"),
    ] {
        assert_eq!(ask(&now, "use.ts", user, quote), ["Unresolved(Unsupported)"], "{quote}");
        for (path, text, doubt) in [("kit.ts", kit, own), ("more.ts", more, added)] {
            let uses = uses_of(&now, path, text, name, Purpose::Read);
            assert!(uses.iter().any(|each| each == doubt), "{path}: {uses:?}");
        }
    }
    assert_eq!(ask(&now, "use.ts", user, "row: Kit.|Row"), ["kit.ts:1:36 Row"]);
    assert_eq!(ask(&now, "use.ts", user, "new |Date"), ["External"]);
    assert_eq!(uses_of(&now, "kit.ts", kit, "|Date", Purpose::Rename), ["use.ts:1:26 Date"]);
    // What a block declares for the first time extends nothing, and neither does the second part of it.
    assert!(!everything(&now).iter().any(|line| line.contains(" Extends ")));
    for (text, found) in [(None, "External"), (Some(more), "Unresolved(Unsupported)")] {
        after_each(&mut project, "more.ts", &[text], |project| {
            assert_eq!(ask(&project.now(), "use.ts", user, "\n|Kit"), [found], "{text:?}");
        });
    }
}

/// Parts of a type can write one member more than once. A lookup shows the first one, and all of them have its uses.
#[test]
fn a_member_that_several_parts_write_is_one() {
    let block = "declare module './user' { interface User { extra: string; go(): void } }\nexport {}\n";
    let user = "import type { User } from './user'\nexport const show = (user: User) => user.go(user.extra)\n";
    let kit = "export interface User { id: number }\n";
    let mut project = Fixture::new(&[("one.ts", block), ("two.ts", block), ("use.ts", user), ("user.ts", kit)]);
    let extra = "use.ts:2:50 extra";
    let lists = |project: &Fixture, paths: &[(&str, &str)]| {
        for (path, text) in paths {
            for purpose in [Purpose::Read, Purpose::Rename] {
                assert_eq!(uses_of(&project.now(), path, text, "|extra", purpose), [extra], "{path} {purpose:?}");
            }
        }
    };
    assert_eq!(ask(&project.now(), "use.ts", user, "user.|extra"), ["one.ts:1:44 extra"]);
    lists(&project, &[("one.ts", block), ("two.ts", block)]);
    // The type itself comes first.
    let whole = "export interface User { id: number; extra: string }\n";
    after_each(&mut project, "user.ts", &[Some(whole)], |project| {
        assert_eq!(ask(&project.now(), "use.ts", user, "user.|extra"), ["user.ts:1:37 extra"]);
        lists(project, &[("one.ts", block), ("two.ts", block), ("user.ts", whole)]);
    });
    // The compiler makes one member of a method with a body and a signature elsewhere as well.
    let class = "export class User { go() {} }\n";
    let now = project.edit("user.ts", Some(class));
    for (path, text) in [("user.ts", class), ("one.ts", block)] {
        assert_eq!(uses_of(&now, path, text, "|go", Purpose::Rename), ["use.ts:2:42 go"], "{path}");
    }
}

/// Behind a block for a module that nobody finds can be any type of the name, and whoever imports an outside module gets
/// the names of the block from there.
#[test]
fn a_block_for_an_unknown_module_leaves_lists_open() {
    let kit = "export interface Page { id: 1; far: 1 }\nexport const Pages = 1\n";
    let block = |module: &str| format!("declare module '{module}' {{ interface Page {{ far: 1 }} }}\nexport {{}}\n");
    let (lost, outside) = (block("./gone"), block("outside"));
    let manifest = ("package.json", "{ \"name\": \"kit\", \"dependencies\": { \"outside\": \"1\" } }");
    let files = [("kit.ts", kit), ("lost.ts", &*lost), ("outside.ts", &*outside), manifest];
    let now = Fixture::new(&files).now();
    let doubt = "Linked lost.ts:1:37 Page";
    assert_eq!(uses_of(&now, "kit.ts", kit, "|Page", Purpose::Read), [doubt]);
    assert_eq!(uses_of(&now, "lost.ts", &lost, "|Page", Purpose::Read), [doubt]);
    // The block can repeat a member of any type of the name, and of no other type.
    let other = "export interface Row { far: 1 }\nexport const far = 1\n";
    let with_other = Fixture::new(&[("lost.ts", &*lost), ("other.ts", other)]).now();
    for quote in ["|far: 1", "const |far"] {
        assert_eq!(uses_of(&with_other, "other.ts", other, quote, Purpose::Read), [""; 0], "{quote}");
    }
    assert_eq!(uses_of(&now, "kit.ts", kit, "|far", Purpose::Read), ["Linked lost.ts:1:44 far"]);
    for purpose in [Purpose::Read, Purpose::Rename] {
        assert_eq!(uses_of(&now, "kit.ts", kit, "|id", purpose), [""; 0], "{purpose:?}");
    }
    assert_eq!(uses_of(&now, "kit.ts", kit, "|Pages", Purpose::Read), [""; 0]);
    // What the block extends can have any of them.
    let more = lost.replace("Page {", "Page extends Base {") + "interface Base { id: 1 }\n";
    let with_base = Fixture::new(&[("kit.ts", kit), ("lost.ts", &more)]).now();
    assert_eq!(uses_of(&with_base, "kit.ts", kit, "|id", Purpose::Rename)[0], doubt);
    assert_eq!(uses_of(&now, "outside.ts", &outside, "|Page", Purpose::Read), [doubt]);
    let far = "Linked lost.ts:1:44 far";
    assert_eq!(uses_of(&now, "outside.ts", &outside, "|far", Purpose::Read), [far]);
    let taker = [&files[..], &[("taker.ts", "import * as it from 'outside'\nit.show()\n")]].concat();
    let taken = Fixture::new(&taker).now();
    let of = |quote: &str| uses_of(&taken, "outside.ts", &outside, quote, Purpose::Read);
    assert_eq!(
        (&of("|Page")[..], &of("|far")[..]),
        (
            &["Linked outside.ts:1:38 Page".into(), doubt.into()][..],
            &["Linked outside.ts:1:45 far".into(), far.into()][..],
        )
    );
    // Nobody else can name what belongs to one declaration in the block.
    let cell = "declare module './gone' { interface Cell<T> { set(value: T): void } }\nexport {}\n";
    let now = Fixture::new(&[("cell.ts", cell)]).now();
    assert_eq!(uses_of(&now, "cell.ts", cell, "|T>", Purpose::Read), ["cell.ts:1:58 T"]);
    assert_eq!(uses_of(&now, "cell.ts", cell, "|value", Purpose::Rename), [""; 0]);
    // The platform can declare more of whatever stands in `declare global`, but nothing adds to an alias.
    let global = "declare global { interface Window { app: 1 } type Alias = 1 }\nexport {}\n";
    let now = Fixture::new(&[("global.ts", global)]).now();
    let of = |quote: &str| uses_of(&now, "global.ts", global, quote, Purpose::Read);
    assert_eq!(
        (of("|Window"), of("|app")),
        (vec!["Linked global.ts:1:28 Window".into()], vec!["Linked global.ts:1:37 app".into()])
    );
    assert_eq!(of("|Alias"), [""; 0]);
}

/// An export can give a type another name, and a block adds to it under that name. Nothing looks for blocks under every
/// name that a type has, so the list says that it does not know.
#[test]
fn a_block_under_another_name_is_a_doubt() {
    let kit = "interface Own { id: 1 }\nexport { Own as Page }\n";
    let more = "declare module './kit' { interface Page { id: 1; next: Page } }\nexport {}\n";
    let user = "import type { Page } from './kit'\nexport const show = (page: Page) => page.id\n";
    let now = Fixture::new(&[("kit.ts", kit), ("more.ts", more), ("use.ts", user)]).now();
    let found = uses_of(&now, "kit.ts", kit, "|Own", Purpose::Read);
    assert_eq!(found[..3], ["kit.ts:2:10 Own", "kit.ts:2:17 Page", "more.ts:1:36 Page"]);
    assert_eq!(found.last().unwrap(), "Linked more.ts:1:36 Page");
    let found = uses_of(&now, "kit.ts", kit, "|id", Purpose::Read);
    assert_eq!(found, ["more.ts:1:43 id", "use.ts:2:42 id", "Linked more.ts:1:43 id"]);
    // The token in the block leads to the other one, so the two are known to be one.
    assert_eq!(uses_of(&now, "more.ts", more, "|id", Purpose::Read), ["use.ts:2:42 id"]);
    let found = uses_of(&now, "more.ts", more, "|Page", Purpose::Read);
    assert_eq!(found, ["more.ts:1:56 Page", "Linked more.ts:1:36 Page"]);
}

/// Whatever stands in a block adds to what has its name in the same place there, however deep.
#[test]
fn a_block_reaches_into_a_namespace() {
    let kit = "export namespace Lib {\n  export interface Box<T> { own: T }\n  export enum Color { Red }\n}\n";
    let more = "declare module './kit' {\n  namespace Lib {\n    interface Box<T> { own: T; extra: T }\n    enum Color { Blue = 1 }\n  }\n  interface Fresh { id: 1; none: Fresh['lost'] }\n}\nexport {}\n";
    let user = "import { Lib } from './kit'\nexport const show = (box: Lib.Box<number>) => [box.own, box.extra, Lib.Color.Red, Lib.Color.Blue]\n";
    let now = Fixture::new(&[("kit.ts", kit), ("more.ts", more), ("use.ts", user)]).now();
    let at = |quote: &str| ask(&now, "use.ts", user, quote).join(", ");
    assert_eq!((at("box.|own"), at("box.|extra")), ("kit.ts:2:29 own".into(), "more.ts:3:32 extra".into()));
    assert_eq!((at("Color.|Red"), at("Color.|Blue")), ("kit.ts:3:23 Red".into(), "more.ts:4:18 Blue".into()));
    for (path, text) in [("kit.ts", kit), ("more.ts", more)] {
        for purpose in [Purpose::Read, Purpose::Rename] {
            assert_eq!(uses_of(&now, path, text, "|own", purpose), ["use.ts:2:52 own"], "{path} {purpose:?}");
            assert_eq!(uses_of(&now, path, text, "|Box", purpose), ["use.ts:2:31 Box"], "{path} {purpose:?}");
        }
    }
    // A namespace with values adds to one that holds types only.
    let (plain, made) = (
        "export namespace Lib { interface Own { id: 1 } }\n",
        "declare module './kit' { namespace Lib { const made: 1 } }\nexport {}\n",
    );
    let types = Fixture::new(&[("kit.ts", plain), ("more.ts", made)]).now();
    assert_eq!(ask(&types, "more.ts", made, "|Lib"), ["more.ts:1:36 Lib", "kit.ts:1:18 Lib"]);
    // What the module does not have is all in the block.
    assert_eq!(uses_of(&now, "more.ts", more, "|id", Purpose::Rename), [""; 0]);
    assert_eq!(ask(&now, "more.ts", more, "Fresh['|lost"), ["Unresolved(NoSuchMember)"]);
}

/// Runs `work` in a language whose classes can have parts in any file of a project, like C#. All files share one table of
/// names. The first letter of a file says to which project it belongs, and nobody knows more about two projects.
fn with_partial_classes(work: impl FnOnce()) {
    let table = Rules {
        lower: |root, builder| {
            lower_ecma(root, builder);
            let classes = builder.facts.decls.as_mut_slice().iter_mut().filter(|decl| decl.kind == DeclKind::Class);
            classes.for_each(|decl| decl.flags |= Flags::PART);
        },
        sharing: Sharing::Package,
        relation: |reader, one, other| {
            let project = |file| reader.path_of(file).rsplit('/').next().map(|name| name.as_bytes()[0]);
            if project(one) == project(other) {
                Relation::Together
            } else {
                Relation::Unknown
            }
        },
        ..*Language::TypeScript.rules()
    };
    with_table(table, work);
}

const ONE: &str = "export namespace Lib { export class R { save() {} } }\n";
const TWO: &str = "export namespace Lib { export class R { run() { this.save() } } }\n";
const MAKER: &str = "import { Lib } from './a_one'\nconst r = new Lib.R()\nr.save()\nr.run()\n";

/// Two files of one project that write a part of a class write one class.
#[test]
fn the_parts_of_a_class_in_one_project_are_one_thing() {
    with_partial_classes(|| {
        let mut project = Fixture::new(&[("a_one.ts", ONE), ("a_two.ts", TWO), ("a_use.ts", MAKER)]);
        let now = project.now();
        assert_eq!(ask(&now, "a_two.ts", TWO, "this.|save"), ["a_one.ts:1:41 save"]);
        assert_eq!(ask(&now, "a_use.ts", MAKER, "Lib.|R"), ["a_one.ts:1:37 R + a_two.ts:1:37 R"]);
        for purpose in [Purpose::Read, Purpose::Rename] {
            for (path, text) in [("a_one.ts", ONE), ("a_two.ts", TWO)] {
                assert_eq!(uses_of(&now, path, text, "class |R", purpose), ["a_use.ts:2:19 R"], "{purpose:?} {path}");
            }
            let saves = ["a_two.ts:1:54 save", "a_use.ts:3:3 save"];
            assert_eq!(uses_of(&now, "a_one.ts", ONE, "|save", purpose), saves, "{purpose:?}");
            assert_eq!(uses_of(&now, "a_two.ts", TWO, "|run", purpose), ["a_use.ts:4:3 run"], "{purpose:?}");
        }
        // A file that leaves takes its part along.
        after_each(&mut project, "a_one.ts", &[None], |project| {
            assert_eq!(ask(&project.now(), "a_two.ts", TWO, "this.|save"), ["Unresolved(NoSuchMember)"]);
        });
        let empty = "export namespace Lib { export class R {} }\n";
        after_each(&mut project, "a_one.ts", &[Some(ONE), Some(empty), Some(ONE)], |_| {});
        assert_eq!(ask(&project.now(), "a_two.ts", TWO, "this.|save"), ["a_one.ts:1:41 save"]);
    });
}

/// Another project can have a class of the same name. Nobody says that the two are one, and nobody says that they are not.
#[test]
fn a_class_that_may_belong_to_another_project_is_a_doubt() {
    with_partial_classes(|| {
        let without = "export namespace Lib { export class R { stop() {} } }\n";
        let files = [("a_one.ts", ONE), ("a_two.ts", TWO), ("a_use.ts", MAKER), ("b_decoy.ts", without)];
        let mut project = Fixture::new(&files);
        // All parts that certainly belong to the class agree, and the other project has no such member.
        assert_eq!(ask(&project.now(), "a_two.ts", TWO, "this.|save"), ["a_one.ts:1:41 save"]);
        let linked = |path: &str| format!("Linked {path}:1:37 R");
        for purpose in [Purpose::Read, Purpose::Rename] {
            let found = uses_of(&project.now(), "a_one.ts", ONE, "class |R", purpose);
            assert!(found.contains(&linked("b_decoy.ts")), "{purpose:?} {found:?}");
            assert!(!found.contains(&linked("a_two.ts")), "{purpose:?} {found:?}");
            let found = uses_of(&project.now(), "b_decoy.ts", without, "class |R", purpose);
            assert!(["a_one.ts", "a_two.ts"].iter().all(|path| found.contains(&linked(path))), "{purpose:?} {found:?}");
        }
        // A new name can be taken there as well.
        let one = file_id(&project.now(), "a_one.ts");
        let now = project.now();
        let facts = now.facts(one).unwrap();
        let save = facts.decls.iter().find(|(_, decl)| facts.text(decl.name) == "save").unwrap().0;
        let against = rename_references(&now, Declared { file: one, decl: save }, "stop", 1).obstacles;
        assert!(against.iter().any(|doubt| doubt.kind == DoubtKind::Taken), "{against:?}");
        let open = "OpenUse(SeveralMembers) a_two.ts:1:54 save";
        after_each(&mut project, "b_decoy.ts", &[Some(ONE)], |project| {
            let both = "one of a_one.ts:1:41 save + b_decoy.ts:1:41 save";
            assert_eq!(ask(&project.now(), "a_two.ts", TWO, "this.|save"), [both]);
            for path in ["a_one.ts", "b_decoy.ts"] {
                let found = uses_of(&project.now(), path, ONE, "|save", Purpose::Read);
                assert!(found.iter().any(|line| line == open), "{path} {found:?}");
            }
        });
        // Only the other project has the member. That it is the only one proves nothing.
        after_each(&mut project, "a_one.ts", &[None], |project| {
            assert_eq!(ask(&project.now(), "a_two.ts", TWO, "this.|save"), ["one of b_decoy.ts:1:41 save"]);
            let found = uses_of(&project.now(), "b_decoy.ts", ONE, "|save", Purpose::Read);
            assert!(found.iter().any(|line| line == open), "{found:?}");
        });
        // The same holds for what the other one extends.
        let base = "class Base { save() {} }\nexport namespace Lib { export class R extends Base {} }\n";
        after_each(&mut project, "b_decoy.ts", &[Some(base)], |project| {
            assert_eq!(ask(&project.now(), "a_two.ts", TWO, "this.|save"), ["Ambiguous(SeveralMembers)"]);
        });
    });
}

/// Both arms of a condition can declare one name. Whoever reads about one of them wants the uses of both, and nothing proves
/// an edit of the two. Without that word of theirs two declarations of one build only collide.
#[test]
fn a_declaration_with_a_variant_has_its_uses() {
    let variants: fn(Node, &mut Builder) = |root, builder| {
        lower_ecma(root, builder);
        builder.facts.decls.as_mut_slice().iter_mut().for_each(|decl| decl.flags |= Flags::VARIANT);
    };
    let arm = "function send() {}\nsend()\n";
    let uses = |lower: fn(Node, &mut Builder), purpose| {
        let table = Rules { lower, relation: |_, _, _| Relation::Together, ..*Language::TypeScript.rules() };
        with_table(table, || {
            let now = Fixture::new(&[("a.ts", arm), ("b.ts", arm)]).now();
            uses_of(&now, "a.ts", arm, "|send() {", purpose)
        })
    };
    assert_eq!(uses(variants, Purpose::Read), ["a.ts:2:1 send", "b.ts:2:1 send"]);
    assert_eq!(uses(variants, Purpose::Rename), ["a.ts:2:1 send", "b.ts:2:1 send", "Linked b.ts:1:10 send"]);
    assert_eq!(uses(lower_ecma, Purpose::Read), ["a.ts:2:1 send"]);
    let table = Rules { relation: |_, _, _| Relation::Together, ..*Language::TypeScript.rules() };
    with_table(table, || {
        let now = Fixture::new(&[("a.ts", arm), ("b.ts", arm), ("user.ts", "send()\n")]).now();
        assert_eq!(ask(&now, "user.ts", "send()\n", "|send"), ["one of a.ts:1:10 send + b.ts:1:10 send"]);
    });
}

/// A type and a value of one name take a new name together, and so does whatever adds to one of them.
#[test]
fn a_value_takes_the_parts_of_its_type_along() {
    let kit = "export interface Shape { id: 1 }\nexport const Shape = { make: 1 }\n";
    let more = "declare module './kit' { interface Shape { extra: 1 } }\nexport {}\n";
    let user = "import { Shape } from './kit'\nexport const show = (shape: Shape) => [shape.extra, Shape.make]\n";
    let now = Fixture::new(&[("kit.ts", kit), ("more.ts", more), ("use.ts", user)]).now();
    let all = ["use.ts:1:10 Shape", "use.ts:2:29 Shape", "use.ts:2:53 Shape"];
    for (path, text, quote) in
        [("kit.ts", kit, "const |Shape"), ("kit.ts", kit, "face |Shape"), ("more.ts", more, "face |Shape")]
    {
        assert_eq!(uses_of(&now, path, text, quote, Purpose::Rename), all, "{path} {quote}");
    }
    // For a reader they are two things.
    assert_eq!(uses_of(&now, "kit.ts", kit, "const |Shape", Purpose::Read), [all[0], all[2]]);
}

/// One build can have a type where another one has a function of the name. Neither takes the place of the other. An `init`
/// has no name that anything could mean.
#[test]
fn a_type_and_a_function_of_one_name_are_no_variants() {
    let kit = |tag: &str, conn: &str| {
        format!("//go:build {tag}\n\npackage kit\n\n{conn}\n\nfunc Open() {{}}\n\nfunc init() {{}}\n")
    };
    let (fast, slow) = (kit("fast", "type Conn struct{}"), kit("!fast", "func Conn() {}"));
    let now = Fixture::new(&[("go.mod", "module kit\n"), ("fast.go", &fast), ("slow.go", &slow)]).now();
    let twins = |at: &str| {
        let line = everything(&now).into_iter().find(|line| line.starts_with(&format!("{at} used"))).unwrap();
        line.split_once("twins ").unwrap().1.to_string()
    };
    for at in ["fast.go:5:6 Conn", "slow.go:5:6 Conn", "fast.go:9:6 init"] {
        assert_eq!(twins(at), "[]", "{at}");
    }
    assert_eq!(twins("fast.go:7:6 Open"), "[\"slow.go:7:6 Open\"]");
}

/// Each clause of a type switch narrows the type of the variable, and declares none of its own.
#[test]
fn a_clause_that_narrows_a_type_declares_nothing() {
    let switch = "package kit\n\nfunc run(value any) int {\n\tswitch it := value.(type) {\n\tcase int:\n\t\treturn it\n\t}\n\treturn 0\n}\n";
    let now = Fixture::new(&[("go.mod", "module kit\n"), ("kit.go", switch)]).now();
    let line = everything(&now).into_iter().find(|line| line.starts_with("kit.go:4:9 it used")).unwrap();
    assert!(line.ends_with("doubts [] twins []"), "{line}");
}

/// A lookup of a name that many blocks add to must not look at all of them. A list goes through every file with the name.
#[test]
fn too_many_blocks_of_one_name_leave_a_doubt() {
    let project = |count: usize| {
        let kit = |at| (format!("kit{at}.ts"), "export interface Pad { own: 1 }\n".to_string());
        let more = |at| {
            (
                format!("more{at}.ts"),
                format!("declare module './kit{at}' {{ interface Pad {{ a{at}: 1 }} }}\nexport {{}}\n"),
            )
        };
        let user = "import type { Pad } from './kit7'\nexport const show = (pad: Pad) => [pad.a7, pad.own]\n";
        let files = (0..count).flat_map(|at| [kit(at), more(at)]).chain([("user.ts".into(), user.into())]);
        let files: Vec<_> = files.collect();
        let listed: Vec<_> = files.iter().map(|(path, text)| (path.as_str(), text.as_str())).collect();
        let now = Fixture::new(&listed).now();
        let kit = uses_of(&now, "kit7.ts", &files[14].1, "|Pad", Purpose::Read);
        (ask(&now, "user.ts", user, "pad.|a7"), ask(&now, "user.ts", user, "pad.|own"), kit)
    };
    let (added, own, uses) = project(20);
    assert_eq!((&added[0][..], &own[0][..]), ("more7.ts:1:43 a7", "kit7.ts:1:24 own"));
    let sites = ["user.ts:1:15 Pad", "user.ts:2:27 Pad"];
    assert_eq!(uses, sites);
    let (added, own, uses) = project(100);
    assert_eq!((&added[0][..], &own[0][..]), ("Unresolved(TooFar)", "kit7.ts:1:24 own"));
    assert_eq!(uses, sites);
}

/// Which of several equal reasons stands against a new name must not depend on chance.
#[test]
fn the_same_rename_has_one_answer() {
    let overloads = "export interface Shape { area(a: 1): void; area(b: 2): void }\n";
    let parts = "interface Deep { size: 1 }\ninterface One extends Deep { area: 1 }\ninterface Two extends Deep, One { area: 1 }\n";
    let stars = "export const run = 1\n";
    // Each build has a struct that gets the new name from another one.
    let row = |tag: &str| format!("//go:build {tag}\n\npackage kit\n\ntype Row struct {{\n\tDeep\n\tArea int\n}}\n");
    let (fast, slow) = (row("fast"), row("!fast"));
    let files = [
        ("go.mod", "module kit\n"),
        ("deep.go", "package kit\n\ntype Deep struct{ Size int }\n"),
        ("fast.go", &fast),
        ("slow.go", &slow),
        ("a.ts", overloads),
        ("b.ts", parts),
        ("c.ts", stars),
        ("d.ts", "export * from './c'\nexport * from './go'\n"),
        ("e.ts", "export * from './c'\nexport * from './go'\n"),
        ("go.ts", "export const go = 1\n"),
    ];
    let now = Fixture::new(&files).now();
    let renames =
        [("a.ts", "area", "new"), ("b.ts", "area", "size"), ("c.ts", "run", "go"), ("fast.go", "Area", "Size")];
    for (path, name, new) in renames {
        let file = file_id(&now, path);
        let facts = now.facts(file).unwrap();
        let decl = facts.decls.iter().find(|(_, decl)| facts.text(decl.name) == name).unwrap().0;
        let ask = || format!("{:?}", rename_references(&now, Declared { file, decl }, new, 1).obstacles);
        let answers: HashSet<_> = (0..200).map(|_| ask()).collect();
        assert_eq!(answers.len(), 1, "{name} to {new}: {answers:?}");
        assert!(!answers.contains("[]"), "{name} to {new} is refused");
    }
}
