---
section: Fixed
---

C++ inherited member lookup now resolves unqualified base names where the derived class declares them, including bases in namespaces reopened across headers and source files and classes nested in another class (`Outer::Base`).
A base that is a class nested in another class (`struct D : Host::Base`) resolves the same way.
Rename previews also flag virtual base methods with project overrides declared without a body.
