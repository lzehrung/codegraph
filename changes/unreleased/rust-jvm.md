---
section: Changed
---

Java and Kotlin answers are more accurate. The code that finds definitions, references and callers in both languages, and checks whether a rename is safe, is now written in Rust, as it is for Go, JavaScript, TypeScript, Python and C#. Java and Kotlin files are read together, so the list of references of a Java method also has its calls from Kotlin. Overloads are told apart by the types of their arguments, and links in Javadoc and KDoc count as references. A class can extend one from a library that is not part of your project. Go-to-definition then still opens the declaration in your project that a name most likely means. The list of references says that it may lack uses, and a rename is refused. If an answer looks wrong, set the environment variable `CODEGRAPH_ENGINE=typescript` to use the older code.
