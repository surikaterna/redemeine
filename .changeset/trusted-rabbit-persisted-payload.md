---
'@redemeine/projection-transport': major
---

`SourceTailPoller` now defaults to `rabbitPayloadTrust: 'persisted-complete'`. Use this mode only on queues restricted to publishers that durably persist the complete immutable Tapeworm commit before publishing it unchanged. Contiguous post-cutover Rabbit deliveries skip indexed payload lookups. Set `rabbitPayloadTrust: 'indexed'` to verify Rabbit payloads against the indexed source, including for queues with untrusted publishers. In either mode, the consumer queue name must match the source-tail queue ID and transport manifest queue ID. A mismatch fails startup before initialization, topology checks, bootstrap, or consumption. Indexed bootstrap, bounded gap recovery, polling, and durable coverage checks remain mandatory in both modes.
