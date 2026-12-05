---
section: Internal
---

The watched-freshness MCP handler test that holds a search-index build no longer fails intermittently on a slow or loaded machine. Its first call builds the index and used to run on the same 300 ms `index_building` budget as the call that must answer `index_building`, so a cold build slower than that answered `index_building` to the first call. The test now fakes the budget timer and ends it after the change arrives. The MCP handlers and servers are unchanged.
