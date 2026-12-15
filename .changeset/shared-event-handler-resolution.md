---
"@redemeine/testing": patch
---

Use the same event-handler lookup in projection fixtures, test depots, and
native projection workers. For raw or structural handler maps receiving
`Order.changed.event`, the first own callable wins in this order:
`Order.changed.event`, `changed`, `Order.changed`, `changed.event`.
Fixtures and the depot previously preferred `changed.event` over the other
fallbacks; ambiguous raw definitions can now select a different handler.
Inherited and non-callable entries do not participate. Native workers retain their
existing precedence and now also try the prefix-only fallback `changed.event`.
Public builder aliases (including mounted event keys) still resolve through the
aggregate's event-name map at build time.
