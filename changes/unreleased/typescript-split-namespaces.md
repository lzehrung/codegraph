---
section: Fixed
---

In TypeScript, a namespace can have parts in several files. If one part calls `price()` and another part declares it, go-to-definition now suggests that function as a likely definition. Before, it found nothing.
