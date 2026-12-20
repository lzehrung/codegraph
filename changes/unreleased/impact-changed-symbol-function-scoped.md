---
section: Added
---

Each changed symbol in impact output (`analyzeImpactFromDiff`, `analyzeImpactStreaming`, `codegraph impact --json`, and MCP `impact`) now has `functionScoped: true` when it is a local or a parameter of a function, lambda, or comprehension. A caller can skip those symbols when it looks up references. Module-level declarations and type members do not carry the field.
