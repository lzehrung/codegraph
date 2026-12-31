---
section: Fixed
---

After a small edit, the build report no longer counts every JSON file of the project under `files.parsed`. A file that no language reads, such as `package.json` or `Cargo.toml`, counts as `cached` as long as it stays the same.
