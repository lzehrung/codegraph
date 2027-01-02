---
section: Changed
---

SCSS, CSS and Less answers are more accurate, because the code behind them is now written in Rust. For example, in `@include theme.paint($shade: theme.$accent)`, go-to-definition opens the mixin, the name of its argument and the variable in `_theme.scss`. In a React, Vue or Svelte file, `styles.card` opens the class `.card` of `card.module.scss`, and the references of the class list it. In four real projects, about 17,600 names open the right definition instead of 8,600. The list of a class stays partial and its rename is refused, because HTML and scripts can use a class that Codegraph does not read there. To get the older answers, set `CODEGRAPH_ENGINE=typescript`.
