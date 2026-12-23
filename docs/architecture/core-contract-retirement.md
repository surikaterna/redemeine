# Runtime-core contract retirement (#210 and #211)

`redemeine-50t2.55.26` removes 50 private root exports (42 type-only, eight runtime values) after the [Mongo V3 retirement](mongo-v3-retirement.md). This is a breaking deletion, not a migration adapter. External custom consumers are unknown. Historical receipts describe their original revisions only.

## What goes away

- The generic document/link store interfaces, write envelopes, durable dedupe keys and retention, RFC6902 store writes, failure taxonomy, atomic-many and watermarks. The five `contracts.test.ts` cases exercised these shapes and fake stores, not the unified executor.
- Queue manifests, digest checks, immutable registry binding and identity comparisons, recording-policy comparison, start anchors, cutover scopes, dispatch admission and coverage advance. Seven `sourceCommitContracts.test.ts` cases leave with the mock order port and registry, as do the installed manifest identity, selector and anchor type checks.
- Dispatch proofs and mismatch errors. All five transport `dispatchBinding.test.ts` cases retire: canonical comparison and anchor isolation, #207's reversed-selector and dropped-definition controls, and both membership/recording policy comparisons. Manifest-only null-prototype JSON acceptance disappears with its last caller.

Target-local replay does **not** establish queue coverage, source continuity, registry stability, payload equality or repair of a missed earlier commit. No replacement guarantees, deployment approval or timing conclusions follow.

## What remains

- Source payloads still require finite, acyclic JSON with plain records, dense arrays and enumerable data properties. Direct and source-envelope tests distinguish cross-realm objects and shared subtrees from null prototypes, accessors, hidden fields, symbols, cycles and invalid numbers.
- Complete bounded reads still check capability, source identity, ordering, continuation, pagination, byte accounting and oversized/incomplete results. Tapeworm reader tests and real hinted-index reads remain independent of admission.
- Checkpoint and cursor subscriptions, builder deduplication, worker registration and dispatch, live routing, join seed integrity, unified stores, history and the shared modifier compiler remain. The installed consumer checks both declaration modes, ESM imports and the CommonJS require boundary. Core remains import-only.

## Final source-turn cleanup (#211)

`redemeine-50t2.55.27` removes another 58 private root names (31 type-only, 27 runtime values). `captureProjectionSourceEvent` takes options fifth, not sixth. No native origin, registration or request seal remains. This supersedes the retained core evidence listed at [#208](mongo-source-turn-retirement.md) and [#209](mongo-v3-retirement.md).

| Former evidence | Disposition |
|---|---|
| #206 witnessed candidate absences | Retire list shape, empty, duplicate and written-ID overlap checks with the witnessed request. Unified missing-member, provisional candidate, unsubscribe and absence/version checks are independent, not a witness against concurrent creation. |
| #206 cross-row capacity | Retire repeated snapshot result charging, persisted error classification and final fence tuple/row limits. Keep measured turn key and raw byte limits, sorted unique target counts, escaped JSON row limits, tuple identifiers and per-occurrence measurement. No cross-row store guarantee follows. |
| #208 `sourceWriteContracts` native noop and second read | Retire request/hint sharing, copy rejection and registered snapshot binding for that port. Test the live edit path separately: a copied transition, different baseline, final state, write or version cannot supply its hint. |
| Metadata, progress and receipt assertions | Retire source collection, Unicode/opaque ID and collision rules for that envelope, obsolete fields, exact progress-target correspondence, revision advance, empty/changed receipt identity, generation/application resume tokens and missing own-record history. Drop the mock store’s three progress shapes and installed `none` progress fixture. Source JSON, UUID, checkpoint, range and live strategy checks stay. |
| Replay, intermediate and final state | Retire source append-to-document verification and the one-versus-32 snapshot scan proof. Test eight nonportable inputs against baseline, finalized capture and replay operands. Ordered RFC 6902 replay rejects a nonportable operand even if the next operation removes it. This tests replay, not capture: only synthetic patch injection isolated the capture operand guard from final-state validation. Unified reducer and store rejection remain separate obligations. |
| Seed write and capture | Retire ordinary/versioned/proxy envelope routing and inherited outer-field rules. Keep descriptor, accessor, position, density, limit, frozen ownership and edge-copy checks. Greenfield certification freezes aliases; removed native unfrozen-alias behavior is not promised. Owned hosted baselines stay distinct. |

Unified snapshots, commits, BSON order and replacement edits, Mongo modifiers, routing and bounded recovery still need independent qualification. Target-local replay cannot prove delivery completeness, source-wide deduplication or recovery of an overtaken commit. Historical comparisons require their pinned trees. Nothing here authorizes rollout.

**Public breaking type change:** `@redemeine/projection` no longer exports `ProjectionDedupeWarningPolicy`. Remove `warnings` (including `warnAtSourceCount` and `warnAtMetadataBytes`) from `in_document` and `own_record` configurations. These thresholds were inert; there is no replacement diagnostic. Strategy selection, the explicit acknowledgement and reason for `none`, and initializer validation are unchanged. The private warning records are also gone.
