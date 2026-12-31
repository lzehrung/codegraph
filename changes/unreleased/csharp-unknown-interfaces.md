---
section: Fixed
---

In C#, a part of a project file that Codegraph cannot read no longer puts most names of the project in doubt. A type takes no members from its interfaces, so it does not matter where an interface such as `IComparable` comes from. An alias in the project file that only some builds have leaves only its own name open. In Humanizer, 3,300 definitions are now certain instead of likely, and 750 lists of references are complete instead of partial.
