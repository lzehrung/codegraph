---
section: Fixed
---

References of a C# declaration are no longer called complete, and a rename no longer safe, when a Razor or XAML file spells the name. Nothing parses the C# in these files, so they now count as an open question. `.razor`, `.cshtml`, `.xaml` and `.axaml` files are part of the index and of text search from now on.
