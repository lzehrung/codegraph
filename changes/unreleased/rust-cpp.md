---
section: Changed
---

C and C++ answers are more accurate and faster, because the code behind them is now written in Rust. For example, `codegraph refs` follows a function from its header to its body and to its callers, and go-to-definition opens the right overload and members of standard types such as `std::vector<Order>`. In five real projects, about 332,600 names open the right definition instead of 254,600, and none opens a wrong one. A function or class that is declared in several places is one entry in the symbol graph, and the graph no longer has an import entry for every name that an `#include` brings. To get the older answers, set `CODEGRAPH_ENGINE=typescript`.
