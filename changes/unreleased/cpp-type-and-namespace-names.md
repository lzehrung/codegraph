---
section: Fixed
---

C++ class, type and namespace names resolve to the class, type or namespace: the qualifier of an out-of-line definition (`void Foo::bar()`), every qualifier of a path (`lib::Foo::make`), and a type written in a parameter, member or variable declaration no longer resolve to a function, constructor or variable, a forward declaration and its definition count as one class, and a type name in a namespace reopened in another file finds the type that namespace declares in an included header. A constructor call (`Foo(1)`, `new Foo(1)`) of a class that declares constructors resolves only where the constructor is proven.
C++ namespace and out-of-line static member renames stay unsafe when Codegraph cannot prove all declaration sites. Unscoped enum constants in a reopened namespace can resolve to their included declaration.
