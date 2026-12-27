/** Ruby scope and safety scenarios (see `../types.ts`). */
import type { LanguageScenarios } from "../types.js";

export const rubyScenarios: LanguageScenarios = {
  "local-from-outer": {
    proof: "run",
    files: {
      "main.rb": `class Machine
  def @[fn]compute(x)
    x + 1
  end

  def run
    @[local]compute = @[use]compute(1)
    @[after]compute
  end
end

puts Machine.new.run, Machine.new.@[u2]compute(2)
`,
    },
    uses: { use: "fn", after: "local", u2: "fn" },
    refs: { fn: ["use", "u2"], local: ["after"] },
    renames: [{ of: "fn", to: "total", edits: ["fn", "use", "u2"] }],
  },
  "header-bindings": {
    proof: "run",
    files: {
      "main.rb": `def @[outer]item
  "outer"
end

def run(xs)
  total = 0
  xs.each { |@[a]item| total += @[ua]item }
  xs.each { |@[b]item| total += @[ub]item }
  "#{@[after]item} #{total}"
end

puts run([1, 2])
`,
    },
    uses: { ua: "a", ub: "b", after: "outer" },
    refs: { outer: ["after"], a: ["ua"], b: ["ub"] },
    renames: [
      { of: "outer", to: "label", edits: ["outer", "after"] },
      { of: "a", to: "first", edits: ["a", "ua"] },
    ],
  },
  reassignment: {
    proof: "run",
    files: {
      "main.rb": `def tally(values)
  @[first]total = 0
  values.each { |v| @[w1]total += v }
  @[u1]total
end

def report
  @[other]total = 5
  @[w2]total = @[r2]total + 1
  @[r3]total
end

puts tally([1, 2]), report
`,
    },
    uses: { w1: "first", u1: "first", r2: "other", r3: ["other", "w2"] },
    refs: { first: ["w1", "u1"], other: { sites: ["r2", "r3"], optional: ["w2"] } },
    renames: [{ of: "first", to: "sum", edits: ["first", "w1", "u1"] }],
  },
  "two-types": {
    proof: "run",
    files: {
      "main.rb": `class First
  def @[first]run
    "first"
  end
end

class Second
  def @[second]run
    "second"
  end
end

def go(flag)
  w = First.new
  w = Second.new if flag
  w.@[u]run
end

puts go(false), go(true)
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
      "main.rb": `class @[cls]Money
  def initialize(amount)
    @amount = amount
  end

  def value
    @amount
  end
end

def @[fn]Money(amount)
  @[c]Money.new(amount)
end

puts @[u1]Money(3).value, @[u2]Money.new(4).value
`,
    },
    uses: { c: "cls", u1: "fn", u2: "cls" },
    refs: { cls: ["c", "u2"], fn: ["u1"] },
    renames: [
      { of: "cls", to: "Cash", edits: ["cls", "c", "u2"] },
      { of: "fn", to: "to_money", edits: ["fn", "u1"] },
    ],
  },
  "unknown-receiver": {
    proof: "run",
    files: {
      "main.rb": `class Job
  def @[run]run
    "job"
  end
end

def start(task)
  task.@[u]run
end

puts start(Job.new)
`,
    },
    uses: { u: null },
    refs: { run: { possible: ["u"] } },
    renames: [{ of: "run", to: "execute", unsafe: true, edits: ["run", "u"] }],
  },
  "override-rename": {
    proof: "run",
    files: {
      "main.rb": `class Shape
  def @[base]area
    1
  end
end

class Square < Shape
  def @[impl]area
    4
  end
end

class Bag
  include Enumerable

  def @[ext]each
    yield 2
    yield 1
  end
end

def total(shapes)
  shapes.sum { |shape| shape.@[poly]area }
end

puts total([Shape.new, Square.new]), Bag.new.sort.inspect
`,
    },
    uses: { poly: null },
    renames: [
      { of: "impl", to: "size", unsafe: true, edits: ["base", "impl", "poly"] },
      { of: "ext", to: "walk", unsafe: true },
    ],
  },
  "redeclared-member": {
    proof: "run",
    files: {
      "main.rb": `class Base
  attr_reader :@[base]label

  def initialize
    @label = "base"
  end
end

class Child < Base
  def @[child]label
    "child"
  end
end

def show(item)
  item.@[poly]label
end

puts show(Base.new), show(Child.new), Child.new.@[u2]label
`,
    },
    uses: { poly: null, u2: "child" },
    renames: [
      { of: "base", to: "title", unsafe: true },
      { of: "child", to: "title", unsafe: true },
    ],
  },
  "parameter-names": {
    proof: "run",
    files: {
      "main.rb": `class Report
  attr_reader :@[attr]title

  def initialize(@[p1]title:)
    @title = @[v1]title
  end
end

def make(@[p2]title:)
  Report.new(title: @[v2]title)
end

@[var]title = "q3"
puts make(@[k]title: @[v]title).@[u1]title
`,
    },
    uses: { v1: "p1", v2: "p2", v: "var", k: "p2", u1: "attr" },
    refs: { p2: ["v2", "k"], var: ["v"], attr: ["u1"] },
    renames: [
      { of: "p2", to: "heading", edits: ["p2", "v2", "k"] },
      { of: "var", to: "subject", edits: ["var", "v"] },
      { of: "attr", to: "name", unsafe: true },
    ],
  },
  "neighbour-import": {
    proof: "run",
    files: {
      "set.rb": `class @[local]Set
end
`,
      "util.rb": `def @[file]width
  1
end
`,
      "util/index.rb": `def @[dir]width
  2
end
`,
      "main.rb": `require "set"
require_relative "util"

puts @[t]Set.new([1, 2]).size, @[u2]width
`,
    },
    uses: { t: null, u2: "file" },
    refs: { local: [], file: ["u2"], dir: [] },
    renames: [
      { of: "local", to: "Bag", edits: ["local"] },
      { of: "file", to: "breadth", edits: ["file", "u2"] },
    ],
  },
  "re-export": {
    proof: "run",
    files: {
      "lib.rb": `module Lib
  def @[load]load
    "lib"
  end

  def self.@[hidden]helper
    "module only"
  end

  alias @[al]fetch @[r1]load
end
`,
      "api.rb": `require_relative "lib"

module Api
  @[c]Loader = Lib
end
`,
      "main.rb": `require_relative "api"

class App
  include Lib

  def run
    [@[u1]load, @[u2]fetch, Api::@[u3]Loader.@[u4]helper]
  end

  def check
    @[u5]helper
  end
end

puts App.new.run.inspect
begin
  App.new.check
rescue NameError
  puts "missing"
end
`,
    },
    uses: { r1: "load", u1: "load", u2: ["load", "al"], u3: "c", u4: "hidden", u5: null },
    refs: { load: { sites: ["r1", "u1"], optional: ["u2", "al"] }, hidden: ["u4"], c: ["u3"] },
    renames: [
      { of: "load", to: "read", edits: ["load", "r1", "u1"] },
      { of: "hidden", to: "assist", edits: ["hidden", "u4"] },
    ],
  },
  nesting: {
    proof: "run",
    files: {
      "main.rb": `module App
  class @[base]Base
    def @[bm]describe
      "app"
    end
  end

  class Child < @[u1]Base
  end
end

class @[top]Base
  def @[tm]describe
    "top"
  end
end

class App::Other < @[u2]Base
end

puts App::Child.new.@[u3]describe, App::Other.new.@[u4]describe
`,
    },
    uses: { u1: "base", u2: "top", u3: "bm", u4: "tm" },
    refs: { base: ["u1"], top: ["u2"] },
    renames: [
      { of: "top", to: "Root", edits: ["top", "u2"] },
      { of: "base", to: "Node", edits: ["base", "u1"] },
    ],
  },
  "build-variants": {
    proof: "run",
    files: {
      "main.rb": `if RUBY_PLATFORM =~ /mswin|mingw/
  def @[win]open_url(url)
    "win #{url}"
  end
else
  def @[posix]open_url(url)
    "posix #{url}"
  end
end

puts @[u]open_url("x")
`,
    },
    uses: { u: { either: ["win", "posix"] } },
    refs: { win: { possible: ["u"], optional: ["posix"] }, posix: { possible: ["u"], optional: ["win"] } },
    renames: [{ of: "posix", to: "browse", unsafe: true, edits: ["win", "posix", "u"] }],
  },
  "two-meanings": {
    proof: "run",
    files: {
      "main.rb": `@[var]name = "ann"
user = { @[short]name: }
puts user[:name], @[u]name
`,
    },
    uses: { short: "var", u: "var" },
    refs: { var: ["short", "u"] },
    renames: [{ of: "var", to: "who", edits: ["var", ["short", "name: who", "name:"], "u"] }],
  },
  "two-spellings": "Ruby names have one spelling; a symbol that names a method is text (see the unread-text row).",
  "unread-text": {
    proof: "run",
    files: {
      "main.rb": `class Store
  def @[fn]save
    "saved"
  end
end

def run(store)
  store.send(:@[s]save)
end

puts Store.new.@[u]save, run(Store.new)
`,
    },
    uses: { u: "fn" },
    refs: { fn: { sites: ["u"], optional: ["s"] } },
    renames: [{ of: "fn", to: "persist", unsafe: true, edits: ["fn", "u", "s"] }],
  },
  "broken-line": {
    proof: "rule",
    files: {
      "main.rb": `def @[fn]load_data
  1
end

def run
  y = @[b]load_data(1 1)
  @[u]load_data
end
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
      "main.rb": `def @[fn]load_data
  "load"
end

def fetch
  "fetch"
end

def run
  read = "local"
  @[u]load_data + read
end

puts run, fetch
`,
    },
    uses: { u: "fn" },
    renames: [
      { of: "fn", to: "fetch", unsafe: true },
      { of: "fn", to: "end", unsafe: true },
      { of: "fn", to: "2load", unsafe: true },
      { of: "fn", to: "read", unsafe: true },
      { of: "fn", to: "load_all", edits: ["fn", "u"] },
    ],
  },
  "static-and-mixin": {
    proof: "run",
    files: {
      "main.rb": `module Loggable
  def @[mix]log
    "log"
  end
end

class Repo
  include Loggable

  def self.@[st]table
    "repos"
  end

  def run
    self.class.@[u2]table
  end
end

class Other
  def @[decoy]log
    "other"
  end
end

repo = Repo.new
puts repo.@[u1]log, repo.run, Repo.@[u3]table, Other.new.@[u4]log
`,
    },
    uses: { u2: "st", u1: "mix", u3: "st", u4: "decoy" },
    refs: { mix: ["u1"], st: ["u2", "u3"] },
    renames: [
      { of: "mix", to: "write", unsafe: true, edits: ["mix", "u1"] },
      { of: "st", to: "name_of_table", edits: ["st", "u2", "u3"] },
    ],
  },
  "gained-member": {
    proof: "run",
    files: {
      "main.rb": `module Order
  def @[fn]price
    1
  end
end

module Product
  def @[other]amount
    2
  end
end

class Cart
  include Order
  include Product
end

cart = Cart.new
puts cart.@[u1]price, cart.@[u2]amount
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
      "price.rb": `class Cart
  def @[fn]price
    1
  end
end

class Other
  def @[decoy]price
    2
  end
end
`,
      "main.rb": `require_relative "price"

class Cart
  def total
    @[u]price + 1
  end
end

puts Cart.new.total
`,
    },
    uses: { u: "fn" },
    refs: { fn: ["u"], decoy: [] },
    renames: [{ of: "fn", to: "cost", edits: ["fn", "u"] }],
  },
  "implicit-name": {
    proof: "run",
    files: {
      "main.rb": `@[fn]rate = 2
puts([1, 2].map { _1 * @[u]rate })
`,
    },
    uses: { u: "fn" },
    refs: { fn: ["u"] },
    renames: [
      { of: "fn", to: "_1", unsafe: true },
      { of: "fn", to: "factor", edits: ["fn", "u"] },
    ],
  },
};
