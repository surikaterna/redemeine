# Projection Runtime v3 Contracts and Invariants (RT3-01)

Status: **Historical v3 baseline — superseded for hosted projections**

The [single-owner ADR](projection-runtime-simplicity.md) supersedes these requirements for the hosted Rabbit/Mongo runtime. The original decisions below document legacy adapter behavior, not requirements for new hosted work.

## 1) Ingestion model: push-first live path

- Live ingestion is **push-first**.
- Worker ingress contract is defined around:
  - `push(envelope)`
  - `pushMany(envelopes)`
- Both methods return **per-item decision outcomes** (ack/nack), not a single batch-wide status.
- Nack outcomes carry:
  - `retryable: boolean`
  - `reason: string`

## 2) Catchup polling boundary

- Catchup polling remains supported, but **only via an adapter boundary**.
- Catchup polling contract is separate from live push ingress contract.
- No contract may require live runtime components to poll directly for new events.

## 3) Routing fanout keying and deterministic source

The retired standalone router returned fanout envelopes with lane keys of the form ``${projectionName}:${targetDocId}``. Its links-first ordering and pre-routing link mutations were specific to that API.

## 4) Indexed reverse streams and join-link fanout expectations

The retired indexed coordinator routed raw `reverseSubscribeStreams` through saved links or membership; hosted registration rejects them. The standalone router's warn-and-skip behavior for missing reverse targets and removals was not an indexed coordinator guarantee. For hosted membership failures, see the [operational runbook](projection-runtime-vnext-runbook.md).

## 5) Store write contract and atomicMany result

- Store contracts must support both write forms:
  - full document writes
  - patch writes
- `atomicMany`-style result contract must return:
  - `highestWatermark`
- Forward-compatible extension point is reserved for:
  - `byLaneWatermark?`

## 6) Per-lane watermark status

- Per-lane watermark persistence/reporting is explicitly marked **deferred extension** for v3.
- `byLaneWatermark` stays optional in contract shapes until dedicated implementation bead lands.

## 7) Public handler context surface (projection package)

- Public projection handler context is write-only and limited to:
  - `subscribeTo(...)`
  - `unsubscribeFrom(...)`
- Getter methods such as `getSubscriptions()` / `getUnsubscriptions()` are internal runtime concerns and must not be exposed in public projection contracts.

## 8) Join hydration mode and `_projection` status envelope

- Join hydration mode contract supports:
  - `replay_all`
  - `snapshot_only`
  - `snapshot_plus_tail`
- `_projection` metadata is intentionally minimal and operational:
  - `status` (`hydrating` | `ready` | `rebuilding` | `failed`)
  - `generation`
  - optional `watermark` and lifecycle timestamps
  - optional `adapter` extension bag for store-specific metadata
- `_projection` metadata **must not include `projectionName`** (superfluous/redundant in projection-scoped storage).

Example:

```json
{
  "total": 42,
  "_projection": {
    "status": "ready",
    "generation": 2,
    "watermark": { "sequence": 1201, "timestamp": "2026-04-09T18:00:02.000Z" },
    "updatedAt": "2026-04-09T18:00:02.000Z",
    "hydratedAt": "2026-04-09T18:00:02.000Z",
    "adapter": {
      "store": "mongodb"
    }
  }
}
```
