---
section: Fixed
---

Member lookup no longer mistakes a receiver's own variable declaration or an initializer local for a member. It still finds members of explicit bodies such as C++ inline aggregates, Go inline interfaces, PHP anonymous classes, Zig container constants, and Kotlin enum entries.
