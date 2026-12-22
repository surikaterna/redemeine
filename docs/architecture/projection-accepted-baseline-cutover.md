# Retired accepted existing-state baseline (redemeine-yscg)

The indexed Mongo transport store has been removed. There is no queue registry hash,
immutable binding, operator baseline B, birth registration, high-watermark H probe,
source admission, coverage CAS or [joined adoption](joined-projection-cutover.md).
The retired protocol accepted pre-B state without auditing it. Do not treat old metadata
as a source of continuity or as authorization to migrate, delete data or resume writes.

The complete Mongo range reader still needs a known source and interval. It checks
whole contiguous commits against the configured partition and bounds, not live queue
coverage or payload equality. Target-local replay cannot prove that earlier commits
arrived, or repair an overtaken gap. Stop admission and preserve ownership evidence;
follow the [hosted recovery procedure](greenfield-projection-service.md#owner-lifecycle-and-proof).
Rebuild separately if continuity cannot be proven.

For historical evidence see the [qualification inventory](projection-p1-qualification.md)
and the pre-retirement source at `5a776384`. This is not a cutover procedure.
