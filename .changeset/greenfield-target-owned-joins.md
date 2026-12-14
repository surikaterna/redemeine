---
"@redemeine/projection-transport": major
---

Greenfield Rabbit/Mongo joins now use target-owned membership sets, including plain `.join()` bindings. Subscribing no longer replaces an existing subscriber, and unsubscribing removes only the current projection document's edge. Plain joins can coexist with `.joinRight()` and typed seed initializers. To reassign between documents, route to both the old member and the new candidate so each can edit its own edge. Rebuilding in a fresh generation may be necessary if earlier preview semantics already evicted subscriptions. The indexed worker, builder API and storage schema are unchanged.
