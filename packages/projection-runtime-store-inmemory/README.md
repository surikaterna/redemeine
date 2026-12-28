# In-memory projection runtime store

`InMemoryGreenfieldProjectionStore` is a copy-on-write reference store for a
serialized coordinator. Use the exact frozen `version` object returned by a
successful snapshot for an update. Copies, inspection results and aborted
observations cannot authorize writes. The observation binds the store, scope,
target and inline source marker. With `own_record`, the marker is a separate
cursor, not part of the view observation. Lazy membership reads expire when
the snapshot callback returns or throws.

Pass `projections` with `projectionName`, `projectionGeneration`, `directOnly`
and optional `changesCollection` per scope to enforce the same logical
registrations as MongoDB. Omit it for dynamic coordinator/depot fixtures:
scopes are then open, joins are allowed and history is optional. Supplied
receipts still need a valid collection identifier and matching application
key and identity fields. Memory checks the repeated receipt fields as well
as the key; MongoDB checks the key and registered collection. Memory reports
a version conflict before checking the next revision if the expected version
is stale or unobserved, so coordinator conflict retries remain possible.
Constructor seeds are fixtures, not commit plans.

The store validates outgoing portable state and publishes complete views,
progress, memberships and receipts together. A staging failure publishes
nothing. It does not simulate MongoDB collection constraints, BSON depth or
wire-size limits, modifier selection, sessions, replica-set durability,
majority acknowledgement or resolution of ambiguous transactions. Exercise
those behaviors with the MongoDB adapter and replica-set tests.
