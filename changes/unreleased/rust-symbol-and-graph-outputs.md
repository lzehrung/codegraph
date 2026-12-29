---
section: Fixed
---

The Rust engine no longer lists TypeScript function type parameters and anonymous object members in symbol outlines. Class fields initialized with functions retain their signatures and show up in implementation queries. Fields with proven function types show up in caller queries. Computed method keys now record their cross-file symbol uses. TypeScript module augmentations no longer appear as subtypes. Go receiver calls no longer create false package-level use edges.
