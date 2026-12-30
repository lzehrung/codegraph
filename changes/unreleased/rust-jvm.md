---
section: Changed
---

Java and Kotlin: when `Service` declares both `send(String)` and `send(int)`, `codegraph refs` now lists `service.send("text")` under the first method and `service.send(3)` under the second. Previously both lists missed both calls. Codegraph also follows calls between Java and Kotlin and includes links in Javadoc and KDoc. In Kotlin, it finds the enum property in `Status.PAID.label` and the method in `Status.entries.map { it.cost() }`. If a library outside the project could supply a closer match, `codegraph goto` can show a `likely definition, not certain`. The reference list stays partial and the rename is unsafe. Codegraph does not run Maven or Gradle, so it can miss generated code and custom source sets. To compare with the previous behavior, set `CODEGRAPH_ENGINE=typescript` for that command, for example `CODEGRAPH_ENGINE=typescript codegraph goto src/Client.java:12:17`.
