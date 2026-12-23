---
section: Fixed
---

C++ members named without `this` inside a member function (`_parent->Unlink()` in `void XMLNode::Unlink() { ... }`, a base class's data member, or a member call from a class body) now resolve through the class and its proven bases, so go-to-definition, `findReferences`, rename previews, and call edges include them. A data member also types its receiver by its written declaration, including `this->a_->b()`, `(*a_).b()`, and `a_[i].b()` on pointers and arrays. A qualified call through a type alias (`base::check(id)` after `using base = P;`) no longer resolves to the enclosing class's own `check`, and macro-recovered constructor initializers no longer create call edges. Rename previews stay unsafe when a method may read an unverified inherited or anonymous-aggregate field.
