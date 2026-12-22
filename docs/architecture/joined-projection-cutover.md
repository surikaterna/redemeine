# Retired joined projection cutover — redemeine-zz6h

The indexed Mongo approval, adoption, live-target and inventory cutover protocol is gone.
Do not seed a live deployment from old instructions. A scoped link, a target marker or
successful replay is not proof of complete history, a safe cutoff or ownership. See
[hosted recovery](greenfield-projection-service.md#owner-lifecycle-and-proof) and the
[standalone inventory](projection-p1-qualification.md).

## Authenticated Mongo fixture

From `packages/projection-transport`, `bash integration/run-real-joined.sh` runs against
MongoDB 8 with collection-scoped roles. A marker in the fixture's `joined_approvals`
collection tests Mongo permissions only. It has no runtime approval semantics. For
both A and B the worker resolves a seeded scalar link and updates its existing target through the independent Mongo store. The receipt requires eight distinct database-qualified
cases and cleanup of fixture users, database and container. This is not an adoption,
concurrent cutover, rollback or broker test.

The 42 cases at `5a776384` map as follows. Each of the first 19 rows applies separately
to **A and B** (projection and generated database prefixes omitted). The final four
rows are individual cases. Retired rejections include their no-adoption/no-coverage
assertions; no such metadata is produced now.

| Previous case | Current disposition |
| --- | --- |
| `new_link_progress_transport_collections_empty_before_seed` | `new_link_dedupe_collections_empty_before_seed`; no transport collection. |
| `missing approval:rejected_no_adoption_or_coverage` | Retired inventory or approval rejection. |
| `operator_insert_only_and_worker_approval_writes_denied_before_activation` | `operator_insert_only_worker_read_only_before_turn`; includes duplicate insert and denied update/delete. |
| `omitted scoped seed:rejected_no_adoption_or_coverage` | Retired inventory or approval rejection. |
| `unscoped ghost:rejected_no_adoption_or_coverage` | Retired inventory or approval rejection. |
| `missing scoped:rejected_no_adoption_or_coverage` | Retired inventory or approval rejection. |
| `wrong scoped type:rejected_no_adoption_or_coverage` | Retired inventory or approval rejection. |
| `unknown scoped:rejected_no_adoption_or_coverage` | Retired inventory or approval rejection. |
| `unknown unscoped:rejected_no_adoption_or_coverage` | Retired inventory or approval rejection. |
| `tombstoned link:rejected_no_adoption_or_coverage` | Retired inventory or approval rejection. |
| `malformed scoped:rejected_no_adoption_or_coverage` | Retired inventory or approval rejection. |
| `tombstone target:rejected_no_adoption_or_coverage` | Retired inventory or approval rejection. |
| `missing target:rejected_no_adoption_or_coverage` | Retired inventory or approval rejection. |
| `overflow:rejected_no_adoption_or_coverage` | Retired inventory or approval rejection. |
| `wrong physical link handle:rejected_no_adoption_or_coverage` | Retired inventory or approval rejection. |
| `independent_clients_same_approval_one_adoption_conflicting_handle_rejected` | Retired concurrent approval and handle conflict. |
| `post_B_joined_target_updated_by_worker_store` | `scalar_target_updated_by_worker_store`; independent CRUD, no B. |
| `worker_approval_writes_denied_after_activation_unsubscribe_restart` | `second_worker_read_only_after_turn_and_link_change`; both clients checked, no adoption restart. |
| `changed_approval_digest_and_physical_handle_rejected_on_restart` | Retired restart identity checks. |
| `multi:second_inventory_failure_snapshot_rolled_back_no_adoption_coverage_progress_or_approval_change` | Retired inventory transaction rollback, not source-turn rollback. |
| `multi:independent_clients_same_inventory_single_adoption_conflicting_inventory_rejected` | Retired concurrent inventory adoption. |
| `empty:unattested_inventory_rejected_no_adoption` | Retired attestation rejection. |
| `empty:attested_code_domain_review_adopts_only_empty_new_links_without_progress_or_coverage` | Retired empty-inventory adoption. |
