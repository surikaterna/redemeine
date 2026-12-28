---
"@redemeine/testing": patch
---

Skip `afterEach` for unmatched fixture events and reject async or generator projection callbacks. `createTestDepot` now rejects nonempty saga registrations instead of silently ignoring them; use the standalone `testSaga` fixture.
