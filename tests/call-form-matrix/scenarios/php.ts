/** PHP scope and safety scenarios (see `../types.ts`). */
import type { LanguageScenarios } from "../types.js";

export const phpScenarios: LanguageScenarios = {
  "local-from-outer": {
    proof: "run",
    files: {
      "main.php": `<?php
function @[fn]compute($x) {
    return $x + 1;
}

function run() {
    @[local]$compute = @[use]compute(1);
    return @[after]$compute;
}

echo run() . " " . @[u2]compute(2) . "\\n";
`,
    },
    uses: { use: "fn", after: "local", u2: "fn" },
    refs: { fn: ["use", "u2"], local: ["after"] },
    renames: [{ of: "fn", to: "total", edits: ["fn", "use", "u2"] }],
  },
  "header-bindings": {
    proof: "run",
    files: {
      "main.php": `<?php
@[outer]$item = "global";

function run(array $xs) {
    $total = 0;
    foreach ($xs as @[a]$item) {
        $total += @[ua]$item;
    }
    foreach ($xs as @[b]$item) {
        $total += @[ub]$item;
    }
    try {
        throw new Exception("x");
    } catch (Exception @[c]$error) {
        echo @[uc]$error->getMessage();
    }
    return @[after]$item . " " . $total;
}

echo run([1, 2]) . @[g]$item . "\\n";
`,
    },
    uses: { ua: ["a", "b"], ub: ["a", "b"], uc: "c", after: ["a", "b"], g: "outer" },
    refs: { outer: ["g"], a: { sites: ["ua", "ub", "after"], optional: ["b"] } },
    renames: [
      {
        of: "outer",
        to: "label",
        edits: [
          ["outer", "$label"],
          ["g", "$label"],
        ],
      },
      {
        of: "a",
        to: "entry",
        edits: [
          ["a", "$entry"],
          ["b", "$entry"],
          ["ua", "$entry"],
          ["ub", "$entry"],
          ["after", "$entry"],
        ],
      },
    ],
  },
  reassignment: {
    proof: "run",
    files: {
      "main.php": `<?php
@[glob]$total = 0;

function add($value) {
    global @[g]$total;
    @[w1]$total = @[r1]$total + $value;
}

function report() {
    @[local]$total = "local";
    @[w2]$total = @[r2]$total . "!";
    return @[r3]$total;
}

add(2);
echo report() . @[r4]$total . "\\n";
`,
    },
    uses: { g: "glob", w1: ["glob", "g"], r1: ["glob", "g"], r2: "local", r3: ["local", "w2"], r4: "glob" },
    refs: { glob: ["g", "w1", "r1", "r4"], local: { sites: ["r2", "r3"], optional: ["w2"] } },
    renames: [
      {
        of: "glob",
        to: "sum",
        edits: [
          ["glob", "$sum"],
          ["g", "$sum"],
          ["w1", "$sum"],
          ["r1", "$sum"],
          ["r4", "$sum"],
        ],
      },
    ],
  },
  "two-types": {
    proof: "run",
    files: {
      "main.php": `<?php
class First {
    public function @[first]run() {
        return "first";
    }
}

class Second {
    public function @[second]run() {
        return "second";
    }
}

function go($flag) {
    $w = new First();
    if ($flag) {
        $w = new Second();
    }
    return $w->@[u]run();
}

echo go(false) . go(true) . "\\n";
`,
    },
    uses: { u: { either: ["first", "second"] } },
    refs: { first: { possible: ["u"] }, second: { possible: ["u"] } },
    renames: [
      { of: "first", to: "start", unsafe: true, edits: ["first", "second", "u"] },
      { of: "second", to: "start", unsafe: true, edits: ["first", "second", "u"] },
    ],
  },
  "type-and-value": {
    proof: "run",
    files: {
      "main.php": `<?php
class @[cls]Response {
    public function __construct(public string $body) {}
}

function @[fn]response($body) {
    return new @[c]Response($body);
}

function send(@[t]Response $response) {
    return $response->body;
}

echo send(@[u1]response("a")) . send(new @[u2]Response("b")) . "\\n";
`,
    },
    uses: { c: "cls", t: "cls", u1: "fn", u2: "cls" },
    refs: { cls: ["c", "t", "u2"], fn: ["u1"] },
    renames: [
      { of: "cls", to: "Reply", edits: ["cls", "c", "t", "u2"] },
      { of: "fn", to: "make_response", edits: ["fn", "u1"] },
    ],
  },
  "unknown-receiver": {
    proof: "run",
    files: {
      "main.php": `<?php
class Job {
    public function @[run]run() {
        return "job";
    }
}

function start($task) {
    return $task->@[u]run();
}

echo start(new Job()) . "\\n";
`,
    },
    uses: { u: null },
    refs: { run: { possible: ["u"] } },
    renames: [{ of: "run", to: "execute", unsafe: true, edits: ["run", "u"] }],
  },
  "override-rename": {
    proof: "run",
    files: {
      "main.php": `<?php
interface Shape {
    public function @[iface]area();
}

class Square implements Shape {
    public function @[impl]area() {
        return 4;
    }
}

class Bag implements Countable {
    public function @[ext]count(): int {
        return 2;
    }
}

function total(Shape $shape) {
    return $shape->@[u1]area();
}

echo total(new Square()) . count(new Bag()) . "\\n";
`,
    },
    uses: { u1: "iface" },
    renames: [
      { of: "impl", to: "size", edits: ["iface", "impl", "u1"] },
      { of: "ext", to: "size", unsafe: true },
    ],
  },
  "redeclared-member": {
    proof: "run",
    files: {
      "main.php": `<?php
class Model {
    protected @[prop]$name = "model";
}

class User extends Model {
    public function @[meth]name() {
        return "method";
    }

    public function show() {
        return $this->@[u1]name . $this->@[u2]name();
    }
}

echo (new User())->show() . "\\n";
`,
    },
    uses: { u1: "prop", u2: "meth" },
    refs: { prop: ["u1"], meth: ["u2"] },
    renames: [
      { of: "prop", to: "title", edits: [["prop", "$title"], "u1"] },
      { of: "meth", to: "label", edits: ["meth", "u2"] },
    ],
  },
  "parameter-names": {
    proof: "run",
    files: {
      "main.php": `<?php
class @[cls]Request {
    public function __construct(public string @[prop]$path) {}
}

function handle(@[t]request @[p]$request) {
    return @[v]$request->@[u]path;
}

function make(string @[p2]$path) {
    return new @[c]Request(@[k]path: @[v2]$path);
}

@[var]$path = "x";
echo handle(make(@[k2]path: @[v3]$path)) . "\\n";
`,
    },
    uses: { t: "cls", v: "p", u: "prop", c: "cls", k: "prop", v2: "p2", k2: "p2", v3: "var" },
    refs: { cls: ["t", "c"], prop: ["u", "k"], p: ["v"], p2: ["v2", "k2"], var: ["v3"] },
    renames: [
      { of: "cls", to: "Payload", edits: ["cls", "t", "c"] },
      { of: "prop", to: "uri", edits: [["prop", "$uri"], "u", "k"] },
      {
        of: "p2",
        to: "route",
        edits: [["p2", "$route"], ["v2", "$route"], "k2"],
      },
    ],
  },
  "neighbour-import": {
    proof: "run",
    files: {
      "lib/strlen.php": `<?php
namespace Lib;

function @[local]strlen($value) {
    return -1;
}
`,
      "DateTime.php": `<?php
namespace App;

class @[cls]DateTime {}
`,
      "main.php": `<?php
namespace App;

use DateTime;

require __DIR__ . "/lib/strlen.php";
require __DIR__ . "/DateTime.php";

echo @[u]strlen("abc") . (new @[t]DateTime("2024-01-01"))->format("Y") . "\\n";
`,
    },
    uses: { u: null, t: null },
    refs: { local: [], cls: [] },
    renames: [
      { of: "local", to: "length", edits: ["local"] },
      { of: "cls", to: "Stamp", edits: ["cls"] },
    ],
  },
  "re-export": {
    proof: "run",
    files: {
      "lib/tools.php": `<?php
namespace App\\Lib;

function @[load]load() {
    return "lib";
}

class @[cls]Loader {
    public function go() {
        return "loader";
    }
}

function @[hidden]helper() {
    return "lib helper";
}
`,
      "main.php": `<?php
namespace App;

require __DIR__ . "/lib/tools.php";

use function App\\Lib\\@[i1]load as @[al]fetch;
use App\\Lib\\@[i2]Loader as @[al2]Reader;

function @[own]helper() {
    return "own";
}

echo @[u1]fetch() . (new @[u2]Reader())->go() . @[u3]helper() . \\App\\Lib\\@[u4]load() . "\\n";
`,
    },
    uses: { u1: ["load", "al"], u2: ["cls", "al2"], u3: "own", u4: "load" },
    refs: {
      load: { sites: ["i1", "u4"], optional: ["u1", "al"] },
      cls: { sites: ["i2"], optional: ["u2", "al2"] },
      own: ["u3"],
      hidden: [],
    },
    renames: [
      { of: "load", to: "read", edits: ["load", "i1", "u4"] },
      { of: "cls", to: "Source", edits: ["cls", "i2"] },
    ],
  },
  nesting: {
    proof: "run",
    files: {
      "base.php": `<?php
namespace App\\Core;

class @[base]Base {
    public function @[bm]describe() {
        return "core";
    }
}
`,
      "main.php": `<?php
namespace App {
    require __DIR__ . "/base.php";

    use App\\Core\\@[i]Base;

    function @[top]helper() {
        return "app";
    }

    class Child extends @[u1]Base {
        public function run() {
            return @[u2]helper() . $this->@[u3]describe();
        }
    }
}

namespace {
    function @[glob]helper() {
        return "global";
    }

    echo (new \\App\\Child())->run() . @[u4]helper() . "\\n";
}
`,
    },
    uses: { u1: "base", u2: "top", u3: "bm", u4: "glob" },
    refs: { base: ["i", "u1"], top: ["u2"], glob: ["u4"] },
    renames: [
      { of: "top", to: "assist", edits: ["top", "u2"] },
      { of: "base", to: "Root", edits: ["base", "i", "u1"] },
    ],
  },
  "build-variants": {
    proof: "run",
    files: {
      "main.php": `<?php
if (PHP_OS_FAMILY === "Windows") {
    function @[win]open_url($url) {
        return "win $url";
    }
} else {
    function @[posix]open_url($url) {
        return "posix $url";
    }
}

echo @[u]open_url("x") . "\\n";
`,
    },
    uses: { u: { either: ["win", "posix"] } },
    refs: { win: { possible: ["u"], optional: ["posix"] }, posix: { possible: ["u"], optional: ["win"] } },
    renames: [{ of: "posix", to: "browse", unsafe: true, edits: ["win", "posix", "u"] }],
  },
  "two-meanings": {
    proof: "run",
    files: {
      "main.php": `<?php
class User {
    public function __construct(public string @[prop]$name) {}
}

@[var]$name = "ann";
$user = new User(@[k]name: @[v]$name);
echo $user->@[u]name . "\\n";
`,
    },
    uses: { k: "prop", v: "var", u: "prop" },
    refs: { prop: ["k", "u"], var: ["v"] },
    renames: [
      { of: "prop", to: "title", edits: [["prop", "$title"], "k", "u"] },
      {
        of: "var",
        to: "who",
        edits: [
          ["var", "$who"],
          ["v", "$who"],
        ],
      },
    ],
  },
  "two-spellings": {
    proof: "run",
    files: {
      "main.php": `<?php
class @[cls]Repo {
    public function @[m]findAll() {
        return "all";
    }
}

function @[fn]loadUser() {
    return "u";
}

echo @[u1]LoadUser() . (new @[c]repo())->@[u2]findall() . "\\n";
`,
    },
    uses: { u1: "fn", c: "cls", u2: "m" },
    refs: { fn: ["u1"], cls: ["c"], m: ["u2"] },
    renames: [
      { of: "fn", to: "readUser", edits: ["fn", "u1"] },
      { of: "m", to: "listAll", edits: ["m", "u2"] },
    ],
  },
  "unread-text": {
    proof: "run",
    files: {
      "main.php": `<?php
class Store {
    public function @[fn]save() {
        return "saved";
    }

    public function run() {
        return call_user_func([$this, "@[s]save"]);
    }
}

echo (new Store())->@[u]save() . (new Store())->run() . "\\n";
`,
    },
    uses: { u: "fn" },
    refs: { fn: { sites: ["u"], optional: ["s"] } },
    renames: [{ of: "fn", to: "persist", unsafe: true, edits: ["fn", "u", "s"] }],
  },
  "broken-line": {
    proof: "rule",
    files: {
      "main.php": `<?php
function @[fn]load_data() {
    return 1;
}

function run() {
    $y = @[b]load_data(1 1);
    return @[u]load_data();
}
`,
    },
    broken: true,
    uses: { u: "fn" },
    refs: { fn: { sites: ["u"], possible: ["b"] } },
    renames: [{ of: "fn", to: "read_data", unsafe: true, edits: ["fn", "b", "u"] }],
  },
  "rename-target": {
    proof: "run",
    files: {
      "main.php": `<?php
function @[fn]load_data() {
    return "load";
}

function fetch() {
    return "fetch";
}

function run() {
    $read = "local";
    return @[u]load_data() . $read;
}

echo run() . fetch() . "\\n";
`,
    },
    uses: { u: "fn" },
    renames: [
      { of: "fn", to: "fetch", unsafe: true },
      { of: "fn", to: "FETCH", unsafe: true },
      { of: "fn", to: "list", unsafe: true },
      { of: "fn", to: "2load", unsafe: true },
      { of: "fn", to: "strlen", unsafe: true },
      { of: "fn", to: "read", edits: ["fn", "u"] },
    ],
  },
  "static-and-mixin": {
    proof: "run",
    files: {
      "main.php": `<?php
trait Loggable {
    public function @[mix]log() {
        return "log";
    }
}

class Repo {
    use Loggable;

    public static function @[st]table() {
        return "repos";
    }
}

class Other {
    public function @[decoy]log() {
        return "other";
    }
}

$repo = new Repo();
echo $repo->@[u1]log() . $repo->@[u2]table() . $repo::@[u3]table() . (new Other())->@[u4]log() . "\\n";
`,
    },
    uses: { u1: "mix", u2: "st", u3: "st", u4: "decoy" },
    refs: { mix: ["u1"], st: ["u2", "u3"] },
    renames: [
      { of: "mix", to: "write", edits: ["mix", "u1"] },
      { of: "st", to: "name", edits: ["st", "u2", "u3"] },
    ],
  },
  "gained-member": {
    proof: "run",
    files: {
      "main.php": `<?php
trait Order {
    public function @[fn]price() {
        return 1;
    }
}

trait Product {
    public function @[other]amount() {
        return 2;
    }
}

class Cart {
    use Order, Product;
}

$cart = new Cart();
echo $cart->@[u1]price() . $cart->@[u2]amount() . "\\n";
`,
    },
    uses: { u1: "fn", u2: "other" },
    refs: { fn: ["u1"], other: ["u2"] },
    renames: [
      { of: "fn", to: "amount", unsafe: true },
      { of: "other", to: "price", unsafe: true },
      { of: "fn", to: "cost", edits: ["fn", "u1"] },
    ],
  },
  "split-body": {
    proof: "run",
    files: {
      "price.php": `<?php
namespace Shop;

function @[fn]price() {
    return 1;
}
`,
      "other.php": `<?php
namespace Other;

function @[decoy]price() {
    return 2;
}
`,
      "main.php": `<?php
namespace Shop;

require __DIR__ . "/price.php";
require __DIR__ . "/other.php";

function total() {
    return @[u]price() + 1;
}

echo total() . "\\n";
`,
    },
    uses: { u: "fn" },
    refs: { fn: ["u"], decoy: [] },
    renames: [{ of: "fn", to: "cost", edits: ["fn", "u"] }],
  },
  "implicit-name": {
    proof: "run",
    files: {
      "main.php": `<?php
$@[fn]rate = 2;
echo $@[u]rate * 3 . "\\n";
`,
    },
    uses: { u: "fn" },
    refs: { fn: ["u"] },
    renames: [
      { of: "fn", to: "this", unsafe: true },
      { of: "fn", to: "factor", edits: ["fn", "u"] },
    ],
  },
};
