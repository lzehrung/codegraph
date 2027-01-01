const value = "$amount: 17 !default;\n";
const forms = {
  variable: [value, "$amount"],
  "default-namespace": ['@use "tokens";\n', "tokens.$amount", { "_tokens.scss": value }],
  alias: ['@use "tokens" as t;\n', "t.$amount", { "_tokens.scss": value }],
  star: ['@use "tokens" as *;\n', "$amount", { "_tokens.scss": value }],
  "forward-prefix": [
    '@use "api" as a;\n',
    "a.$ui-amount",
    { "_api.scss": '@forward "tokens" as ui-* show $ui-amount;\n', "_tokens.scss": value },
  ],
  "forward-hide": [
    '@use "api";\n',
    "api.$amount",
    { "_api.scss": '@forward "tokens" hide $other;\n', "_tokens.scss": `${value}$other: 9;\n` },
  ],
  configure: ['@use "tokens" with ($amount: 17);\n', "tokens.$amount", { "_tokens.scss": "$amount: 9 !default;\n" }],
  "configure-forward": [
    '@use "api";\n',
    "api.$ui-amount",
    { "_api.scss": '@forward "tokens" as ui-* with ($amount: 17);\n', "_tokens.scss": "$amount: 9 !default;\n" },
  ],
  legacy: ['@import "tokens";\n', "$amount", { "_tokens.import.scss": value, "_tokens.scss": "$amount: 9;\n" }],
  keyword: ["@function read($amount) { @return $amount; }\n", "read($amount: 17)"],
  "parameter-default": [`${value}@function read($n: $amount) { @return $n; }\n`, "read()"],
  "module-function": [
    '@use "tokens";\n',
    "tokens.read(17)",
    { "tokens/_index.scss": "@function read($n) { @return $n; }\n" },
  ],
};
const containers = {
  property: (body) => `.sample { ${body} }`,
  "mixin-body": (body) => `@mixin emit { ${body} }\n.sample { @include emit; }`,
  "content-using": (body) => `@mixin emit { @content(2); }\n.sample { @include emit using ($ignored) { ${body} } }`,
  "nested-media": (body) => `@media (width > 1px) { .sample { ${body} } }`,
  loop: (body) => `@each $item in (1, 2) { .sample-#{$item} { ${body} } }`,
};
export function* scssPlaces() {
  for (const [id, [prelude, expr, files]] of Object.entries(forms)) {
    for (const [where, wrap] of Object.entries(containers)) {
      const body = wrap(`--witness:#{${expr}};`);
      yield {
        id: `program-${id}-${where}`,
        files: { ...files, "main.scss": `${prelude}${body}\n` },
        expected: "--witness:17",
      };
    }
  }
  for (const ext of ["css", "scss"]) {
    const file = `style.module.${ext}`;
    yield {
      id: `program-css-modules-${ext}`,
      files: {
        [file]: ".card { color: red; }\n.button { composes: card; color: blue; }\n",
        "view.ts": `import sheet from "./${file}";\nexport const classNames = [sheet.card, sheet["button"]];\n`,
      },
      run: true,
    };
  }
}
