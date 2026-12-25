/** Kotlin scope and safety scenarios (see `../types.ts`); no compiler is available, so each answer is by rule. */
import type { LanguageScenarios } from "../types.js";

export const kotlinScenarios: LanguageScenarios = {
  "local-from-outer": {
    proof: "rule",
    files: {
      "Main.kt": `class Form(private val @[prop]name: String?) {
    fun run(): String {
        val @[local]name = @[use]name ?: return "none"
        return @[after]name
    }
}

fun main() {
    println(Form("a").run())
}
`,
    },
    uses: { use: "prop", after: "local" },
    refs: { prop: ["use"], local: ["after"] },
    renames: [{ of: "prop", to: "title", edits: ["prop", "use"] }],
  },
  "header-bindings": {
    proof: "rule",
    files: {
      "Main.kt": `val @[outer]item = "outer"

fun run(xs: List<Int>): String {
    var total = 0
    for (@[a]item in xs) total += @[ua]item
    for (@[b]item in xs) total += @[ub]item
    try {
        "x".toInt()
    } catch (@[c]item: NumberFormatException) {
        total += @[uc]item.hashCode()
    }
    when (val @[d]item = total) {
        0 -> total = @[ud]item
    }
    xs.forEach { @[e]item -> total += @[ue]item }
    return @[after]item + total
}

fun main() {
    println(run(listOf(1)))
}
`,
    },
    uses: { ua: "a", ub: "b", uc: "c", ud: "d", ue: "e", after: "outer" },
    refs: { outer: ["after"], a: ["ua"], b: ["ub"], c: ["uc"], d: ["ud"], e: ["ue"] },
    renames: [
      { of: "outer", to: "label", edits: ["outer", "after"] },
      { of: "a", to: "first", edits: ["a", "ua"] },
    ],
  },
  reassignment: {
    proof: "rule",
    files: {
      "Main.kt": `var @[top]total = 0

fun add(value: Int) {
    @[w1]total = @[r1]total + value
}

fun report(): Int {
    var @[local]total = 5
    @[w2]total += 1
    return @[r3]total
}

fun main() {
    add(2)
    println(report() + @[r4]total)
}
`,
    },
    uses: { w1: "top", r1: "top", w2: "local", r3: "local", r4: "top" },
    refs: { top: ["w1", "r1", "r4"], local: ["w2", "r3"] },
    renames: [{ of: "top", to: "sum", edits: ["top", "w1", "r1", "r4"] }],
  },
  "two-types": {
    proof: "rule",
    files: {
      "Main.kt": `interface Runner {
    fun @[iface]run(): String
}

class First : Runner {
    override fun @[first]run() = "first"
}

class Second : Runner {
    override fun @[second]run() = "second"
}

fun go(flag: Boolean): String {
    var w: Runner = First()
    if (flag) w = Second()
    return w.@[u]run()
}
`,
    },
    uses: { u: "iface" },
    renames: [
      { of: "first", to: "start", unsafe: true, edits: ["iface", "first", "second", "u"] },
      { of: "second", to: "start", unsafe: true, edits: ["iface", "first", "second", "u"] },
    ],
  },
  "type-and-value": {
    proof: "rule",
    files: {
      "Main.kt": `interface @[type]Job {
    val id: Int
}

private class JobImpl(override val id: Int) : @[t1]Job

fun @[fn]Job(id: Int): @[t2]Job = JobImpl(id)

fun main() {
    val job: @[t3]Job = @[u1]Job(1)
    println(job.id)
}
`,
    },
    uses: { t1: "type", t2: "type", t3: "type", u1: "fn" },
    refs: { type: ["t1", "t2", "t3"], fn: ["u1"] },
    renames: [
      { of: "type", to: "Task", edits: ["type", "t1", "t2", "t3"] },
      { of: "fn", to: "makeJob", edits: ["fn", "u1"] },
    ],
  },
  "unknown-receiver": {
    proof: "rule",
    files: {
      "Main.kt": `class Job {
    fun @[run]run() = "job"
}

fun start() {
    val task = JobRegistry.first()
    task.@[u]run()
}
`,
    },
    broken: true,
    uses: { u: null },
    refs: { run: { optional: ["u"], partial: true } },
    renames: [{ of: "run", to: "execute", unsafe: true, edits: ["run", "u"] }],
  },
  "override-rename": {
    proof: "rule",
    files: {
      "Main.kt": `interface Shape {
    fun @[iface]area(): Int
}

class Square : Shape {
    override fun @[impl]area() = 4
}

class Task : Runnable {
    override fun @[ext]run() {
        println("ran")
    }
}

fun total(shape: Shape) = shape.@[u1]area()

fun main() {
    println(total(Square()))
    Thread(Task()).run()
}
`,
    },
    uses: { u1: "iface" },
    renames: [
      { of: "impl", to: "size", edits: ["iface", "impl", "u1"] },
      { of: "ext", to: "execute", unsafe: true },
    ],
  },
  "redeclared-member": {
    proof: "rule",
    files: {
      "Main.kt": `open class Base {
    val @[prop]size: Int = 1
}

class Child : Base() {
    fun @[fn]size() = 2
}

fun main() {
    val child = Child()
    println(child.@[u1]size + child.@[u2]size())
}
`,
    },
    uses: { u1: "prop", u2: "fn" },
    refs: { prop: ["u1"], fn: ["u2"] },
    renames: [
      { of: "prop", to: "total", edits: ["prop", "u1"] },
      { of: "fn", to: "count", edits: ["fn", "u2"] },
    ],
  },
  "parameter-names": {
    proof: "rule",
    files: {
      "Main.kt": `enum class @[type]Color {
    RED
}

class Paint(val @[prop]name: String) {
    fun describe(@[p2]Color: @[t1]Color) = @[v2]Color.name + this.@[um]name
}

fun main() {
    val @[var]name = "x"
    println(Paint(@[k]name = @[v1]name).describe(@[t2]Color.RED))
}
`,
    },
    uses: { t1: "type", v2: "p2", um: "prop", k: "prop", v1: "var", t2: "type" },
    refs: { type: ["t1", "t2"], p2: ["v2"], prop: ["um", "k"], var: ["v1"] },
    renames: [
      { of: "prop", to: "label", edits: ["prop", "um", "k"] },
      { of: "type", to: "Hue", edits: ["type", "t1", "t2"] },
      { of: "p2", to: "shade", edits: ["p2", "v2"] },
    ],
  },
  "neighbour-import": {
    proof: "rule",
    files: {
      "Math.kt": `fun @[local]max(a: Int, b: Int) = 0
`,
      "Main.kt": `import kotlin.math.max

fun main() {
    println(@[u]max(1, 2))
}
`,
    },
    uses: { u: null },
    refs: { local: [] },
    renames: [{ of: "local", to: "smallest", edits: ["local"] }],
  },
  "re-export": {
    proof: "rule",
    files: {
      "lib/Lib.kt": `package lib

fun @[load]load() = "lib"

fun @[save]save() = "saved"

private fun @[hidden]helper() = "private"
`,
      "Main.kt": `import lib.*
import lib.@[i1]save as @[al]store

fun @[own]helper() = "own"

fun main() {
    println(@[u1]load() + @[u2]store() + @[u3]helper())
}
`,
    },
    uses: { u1: "load", u2: "save", u3: "own" },
    refs: { load: ["u1"], save: { sites: ["i1"], optional: ["u2", "al"] }, own: ["u3"], hidden: [] },
    renames: [
      { of: "load", to: "read", edits: ["load", "u1"] },
      { of: "save", to: "persist", edits: ["save", "i1"] },
    ],
  },
  nesting: {
    proof: "rule",
    files: {
      "core/Core.kt": `package core

open class @[base]Base {
    fun @[bm]describe() = "core"
}

class Outer {
    class @[nested]Base {
        fun @[nm]describe() = "nested"
    }

    fun run() = @[u2]Base().@[u3]describe()

    companion object {
        fun @[sh]secret() = "s"
    }

    class Inner {
        fun go() = @[u1]secret()
    }
}
`,
      "Main.kt": `import core.*

class Child : @[u4]Base()

fun main() {
    println(Child().@[u5]describe() + Outer().run() + Outer.Inner().go())
}
`,
    },
    uses: { u2: "nested", u3: "nm", u1: "sh", u4: "base", u5: "bm" },
    refs: { nested: ["u2"], base: ["u4"] },
    renames: [
      { of: "base", to: "Root", edits: ["base", "u4"] },
      { of: "nested", to: "Node", edits: ["nested", "u2"] },
    ],
  },
  "build-variants": {
    proof: "rule",
    files: {
      "src/commonMain/kotlin/Platform.kt": `expect fun @[exp]platformName(): String
`,
      "src/jvmMain/kotlin/Platform.kt": `actual fun @[jvm]platformName() = "jvm"
`,
      "src/jsMain/kotlin/Platform.kt": `actual fun @[js]platformName() = "js"
`,
      "src/commonMain/kotlin/Main.kt": `fun greet() = @[u]platformName()
`,
    },
    uses: { u: "exp" },
    renames: [
      { of: "exp", to: "osName", edits: ["exp", "jvm", "js", "u"] },
      { of: "jvm", to: "osName", edits: ["exp", "jvm", "js", "u"] },
    ],
  },
  "two-meanings": {
    proof: "rule",
    files: {
      "Main.kt": `data class User(val @[prop]name: String)

fun main() {
    val @[var]name = "ann"
    val user = User(@[k]name = @[v]name)
    val copy = user.copy(@[k2]name = "bo")
    println(user.@[u]name + copy.@[u2]name)
}
`,
    },
    uses: { k: "prop", v: "var", k2: "prop", u: "prop", u2: "prop" },
    refs: { prop: ["k", "k2", "u", "u2"], var: ["v"] },
    renames: [
      { of: "prop", to: "title", edits: ["prop", "k", "k2", "u", "u2"] },
      { of: "var", to: "who", edits: ["var", "v"] },
    ],
  },
  "two-spellings": {
    proof: "rule",
    files: {
      "Main.kt": `fun @[fn]load() = "x"

fun main() {
    println(@[u1]load() + @[u2]\`load\`())
}
`,
    },
    uses: { u1: "fn", u2: "fn" },
    refs: { fn: ["u1", "u2"] },
    renames: [{ of: "fn", to: "read", edits: ["fn", "u1", "u2"] }],
  },
  "unread-text": {
    proof: "rule",
    files: {
      "Main.kt": `class Store {
    fun @[fn]save() = "saved"
}

fun main() {
    val store = Store()
    val result = Store::class.java.getMethod("@[s]save").invoke(store)
    println(store.@[u]save() + result)
}
`,
    },
    uses: { u: "fn" },
    refs: { fn: { sites: ["u"], possible: ["s"] } },
    renames: [{ of: "fn", to: "persist", unsafe: true, edits: ["fn", "u", "s"] }],
  },
  "broken-line": {
    proof: "rule",
    files: {
      "Main.kt": `fun @[fn]load() = 1

fun run(): Int {
    val y = @[b]load(1 1)
    return @[u]load()
}
`,
    },
    broken: true,
    uses: { u: "fn" },
    refs: { fn: { sites: ["u"], optional: ["b"], partial: true } },
    renames: [{ of: "fn", to: "read", unsafe: true, edits: ["fn", "b", "u"] }],
  },
  "rename-target": {
    proof: "rule",
    files: {
      "Main.kt": `fun @[fn]load() = "load"

fun fetch() = "fetch"

fun run(): String {
    fun peek() = "peek"
    return @[u]load() + peek()
}
`,
    },
    uses: { u: "fn" },
    renames: [
      { of: "fn", to: "fetch", unsafe: true },
      { of: "fn", to: "when", unsafe: true },
      { of: "fn", to: "2load", unsafe: true },
      { of: "fn", to: "peek", unsafe: true },
      { of: "fn", to: "loadAll", edits: ["fn", "u"] },
    ],
  },
  "static-and-mixin": {
    proof: "rule",
    files: {
      "Main.kt": `class Repo {
    companion object {
        fun @[st]table() = "repos"
    }
}

interface Loggable {
    fun @[mix]trace() = "trace"
}

class Audit : Loggable

fun Repo.@[ext]log() = "log"

class Other {
    fun @[decoy]log() = "other"
}

fun main() {
    val repo = Repo()
    println(repo.@[u1]log() + Repo.@[u2]table() + Audit().@[u3]trace() + Other().@[u4]log())
}
`,
    },
    uses: { u1: "ext", u2: "st", u3: "mix", u4: "decoy" },
    refs: { ext: ["u1"], st: ["u2"], mix: ["u3"] },
    renames: [
      { of: "ext", to: "write", edits: ["ext", "u1"] },
      { of: "st", to: "name", edits: ["st", "u2"] },
    ],
  },
};
