type Row = {
  language: string;
  extension: string;
  external: string;
  sources: readonly [owner: string, bases: string];
  indexedSafe?: true;
  affected?: readonly string[];
  unrelated?: readonly string[];
};

const typescript: Row = {
  language: "TypeScript",
  extension: "ts",
  external: "Outside",
  sources: [
    `import type { Outside } from "external";
import { Bridge, Known } from "./bases";
class Direct implements Outside {
  outside() {}
  private hidden() {}
  static localStatic() {}
}
class Indirect extends Bridge { through() {} }
class Indexed extends Known { override indexed() {} onlyHere() {} }
class Mixed extends Known implements Outside { override baseSlot() {} }
`,
    `import { Outside } from "external";
export class Bridge extends Outside {}
export class Known { indexed() {} baseSlot() {} }
`,
  ],
  affected: ["outside", "through", "baseSlot"],
  unrelated: ["localStatic"],
};

export const EXTERNAL_SUPERTYPE_RENAME_ROWS: readonly Row[] = [
  typescript,
  {
    ...typescript,
    language: "TSX",
    extension: "tsx",
    sources: [
      typescript.sources[0]
        .replace('import type { Outside } from "external";', 'import type * as library from "external";')
        .replaceAll("implements Outside", "implements library.Outside"),
      typescript.sources[1],
    ],
  },
  {
    language: "Java",
    extension: "java",
    external: "Outside",
    sources: [
      `package demo;
import external.Outside;
class Direct implements Outside {
  @Override public void outside() {}
  private void hidden() {}
  static void localStatic() {}
}
class Indirect extends Bridge { @java.lang.Override public void through() {} }
class Indexed extends Known { @Override public void indexed() {} void onlyHere() {} }
class MarkerOnly extends Object implements java.io.Serializable, Cloneable { void mine() {} }
`,
      `package demo;
import external.Outside;
abstract class Bridge implements Outside {}
class Known { public void indexed() {} }
`,
    ],
    unrelated: ["localStatic", "mine"],
  },
  {
    language: "Kotlin",
    extension: "kt",
    external: "Outside",
    sources: [
      `package demo
import external.Outside
class Direct : Outside {
  override fun outside() {}
  private fun hidden() {}
  fun mine() {}
}
class Indirect : Bridge() { override val through = 1 }
class Indexed : Known() {
  override fun indexed() {}
  fun onlyHere() {}
}
`,
      `package demo
import external.Outside
abstract class Bridge : Outside
open class Known { open fun indexed() {} }
`,
    ],
    unrelated: ["mine"],
  },
  {
    language: "Swift",
    extension: "swift",
    external: "Outside",
    sources: [
      `import Library
struct Direct {
  var outside: Int { 1 }
  private func hidden() {}
}
class Indirect: Bridge { override func through() {} }
class Indexed: Known {
  override func indexed() {}
  func onlyHere() {}
}
struct MarkerOnly: Swift.Sendable { func mine() {} }
`,
      `import Library
extension Direct: Outside {}
class Bridge: Outside {}
class Known { func indexed() {} }
`,
    ],
    indexedSafe: true,
    unrelated: ["mine"],
  },
  {
    language: "C++",
    extension: "cpp",
    external: "ext::Outside",
    sources: [
      `#include "bases.hpp"
struct Direct : ext::Outside {
  void outside() override {}
  static void localStatic() {}
private:
  void privateOverride() override {}
  void hidden() {}
};
struct Indirect : demo::Bridge { void through() {} };
struct Indexed : demo::Known { void indexed() override {} void onlyHere() {} };
`,
      `#include <external.hpp>
namespace demo {
struct Bridge : ext::Outside {};
struct Known { virtual void indexed() {} };
}
`,
    ],
    indexedSafe: true,
    affected: ["outside", "through", "privateOverride"],
    unrelated: ["localStatic"],
  },
  {
    language: "PHP",
    extension: "php",
    external: "Outside",
    sources: [
      `<?php
class Direct implements \\Outside {
  #[\\Override] public function outside() {}
  private function hidden() {}
  public function mine() {}
}
class Indirect extends Bridge { #[\\Override] public function through() {} }
class Indexed extends Known { #[\\Override] public function indexed() {} public function onlyHere() {} }
class SeparateContract extends PrivateBase implements \\Outside { #[\\Override] public function privateBaseSlot() {} }
`,
      `<?php
abstract class Bridge implements \\Outside {}
class Known { public function indexed() {} }
class PrivateBase { private function privateBaseSlot() {} }
`,
    ],
    indexedSafe: true,
    affected: ["outside", "through", "privateBaseSlot"],
    unrelated: ["mine"],
  },
  {
    language: "Python",
    extension: "py",
    external: "external.Outside",
    sources: [
      `import external
import typing as t
from typing import override
from abc import ABC
from typing import Generic, Protocol, TypeVar
from bases import Bridge, Known
class Direct(external.Outside):
    @override
    def outside(self): pass
    def __hidden(self): pass
class Indirect(Bridge):
    def through(self): pass
class Indexed(Known):
    @override
    def indexed(self): pass
    def onlyHere(self): pass
T = TypeVar("T")
class MarkerOnly(ABC, Generic[T]):
    def mine(self): pass
class Plain(object):
    def objectHelper(self): pass
class Contract(Protocol):
    def protocolHelper(self) -> int: return 1
class AliasedGeneric(t.Generic[T]):
    def genericAliasHelper(self): pass
class AliasedProtocol(t.Protocol):
    def protocolAliasHelper(self) -> int: return 1
`,
      `import external
class Bridge(external.Outside): pass
class Known:
    def indexed(self): pass
`,
    ],
    indexedSafe: true,
    unrelated: ["mine", "objectHelper", "protocolHelper", "genericAliasHelper", "protocolAliasHelper"],
  },
  {
    language: "Ruby",
    extension: "rb",
    external: "Outside",
    sources: [
      `require_relative 'bases'
class Direct < Outside
  def outside; super; end
  private def hidden; end
end
class Indirect < Bridge
  def through; super; end
end
class Indexed < Known
  def indexed; super; end
  def onlyHere; end
end
`,
      `class Bridge < Outside; end
class Known
  def indexed; end
end
`,
    ],
    indexedSafe: true,
  },
];

const tsDecoy = "class Decoy { run() {} }\n";

export const EXTERNAL_SUPERTYPE_FORMS: readonly {
  form: string;
  extension: string;
  external: string;
  owner: string;
  decoy: string;
  barrel?: string;
  member?: string;
}[] = [
  {
    form: "TypeScript re-export",
    extension: "ts",
    external: "Outside",
    owner: 'import { Outside } from "./barrel"; class Derived extends Outside { run() {} }\n',
    barrel: 'export { Outside } from "external";\n',
    decoy: tsDecoy,
  },
  {
    form: "TypeScript generic base",
    extension: "ts",
    external: "Outside",
    owner: 'import type { Outside } from "external"; class Derived implements Outside<number> { run() {} }\n',
    decoy: tsDecoy,
  },
  {
    form: "TypeScript type alias",
    extension: "ts",
    external: "Base",
    owner: 'import type { Outside } from "external"; type Base = Outside; class Derived implements Base { run() {} }\n',
    decoy: tsDecoy,
  },
  {
    form: "TypeScript static method",
    extension: "ts",
    external: "Outside",
    owner: 'import { Outside } from "external"; class Derived extends Outside { static run() {} }\n',
    decoy: "class Decoy { static run() {} }\n",
  },
  {
    form: "Python generic base",
    extension: "py",
    external: "external.Outside",
    owner: "import external\nclass Derived(external.Outside[int]):\n    def run(self): pass\n",
    decoy: "class Decoy:\n    def run(self): pass\n",
  },
  {
    form: "Java nested class",
    extension: "java",
    external: "Outside",
    owner:
      "import external.Outside;\nclass Outer { static class Derived implements Outside { @Override public void run() {} } }\n",
    decoy: "class Decoy { public void run() {} }\n",
  },
  {
    form: "Kotlin import alias",
    extension: "kt",
    external: "Contract",
    owner: "import external.Outside as Contract\nclass Derived : Contract { override fun run() {} }\n",
    decoy: "class Decoy { fun run() {} }\n",
  },
  {
    form: "Ruby qualified outside constant",
    extension: "rb",
    external: "Lib::Base",
    owner: "class Derived < Lib::Base; def run; end; end\n",
    decoy: "class Decoy; def run; end; end\n",
  },
  {
    form: "JavaScript superclass",
    extension: "js",
    external: "Component",
    owner: 'import { Component } from "external"; class Derived extends Component { render() {} }\n',
    decoy: "class Decoy { render() {} }\n",
    member: "render",
  },
  {
    form: "JSX superclass",
    extension: "jsx",
    external: "Component",
    owner: 'import { Component } from "external"; class Derived extends Component { render() { return <span />; } }\n',
    decoy: "class Decoy { render() { return <span />; } }\n",
    member: "render",
  },
];

const rubyBase = "module App; module Cmd; class Base < Outside; def run; end; end; end; end\n";
export const RUBY_PROJECT_SUPERTYPE_ROWS = [
  {
    form: "Ruby nested module",
    owner: "child.rb",
    sources: {
      "base.rb": rubyBase,
      "child.rb": "module App; module Cmd; class Child < Base; def run; end; def helper; end; end; end; end\n",
    },
  },
  {
    form: "Ruby qualified constant",
    owner: "child.rb",
    sources: {
      "base.rb": rubyBase,
      "child.rb": "module App; class Child < App::Cmd::Base; def run; end; def helper; end; end; end\n",
    },
  },
] as const;

export const UNRESOLVED_PROJECT_SUPERTYPE_ROWS: readonly {
  form: string;
  owner: string;
  sources: Readonly<Record<string, string>>;
  unmatchedOverride?: string;
}[] = [
  ...RUBY_PROJECT_SUPERTYPE_ROWS.map(({ form, owner, sources }) => ({
    form: `${form} with conflicting bases`,
    owner,
    sources: { ...sources, "conflict.rb": "module App; module Cmd; class Base < Different; end; end; end\n" },
  })),
  {
    form: "C++ same namespace",
    owner: "child.cpp",
    sources: {
      "base.hpp": "namespace app { class Base { public: virtual void run() {} }; }\n",
      "child.cpp":
        '#include "base.hpp"\nnamespace app { struct Child : Base { void run() override {} void helper() {} void missing() override {} }; }\n',
    },
    unmatchedOverride: "missing",
  },
];
