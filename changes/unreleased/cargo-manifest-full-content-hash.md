---
section: Fixed
---

Fix warm builds and updates answering from a stale Rust crate graph after a same-size edit inside a Cargo manifest larger than 8 KiB. The resolver fingerprint hashed only the first and last 4 KiB of each `Cargo.toml`, so a same-length change in between (a renamed path dependency or a retargeted `[lib].path`, with the modification time restored) left importers bound to the old crate until another input changed. Each `Cargo.toml` is now hashed in full, so every warm build matches a cold build; a project whose manifests are all under 4 KiB sees no change.
