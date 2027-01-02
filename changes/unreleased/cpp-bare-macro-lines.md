---
section: Fixed
---

C++ navigation now finds declarations after standalone macros. For example, Codegraph can find a Qt class's constructor and members when `Q_OBJECT` appears on its own line before `public:`. It also keeps written classes and namespaces visible after bare namespace macros, without expanding the macros.
