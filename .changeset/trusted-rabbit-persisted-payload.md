---
'@redemeine/projection-transport': major
---

`SourceTailPoller` now defaults to `rabbitPayloadTrust: 'persisted-complete'`. Publishers must durably persist the complete immutable Tapeworm commit before publishing it unchanged. Contiguous post-cutover Rabbit deliveries skip indexed payload lookups. Set `rabbitPayloadTrust: 'indexed'` before upgrading to retain the previous verification behavior, including for queues with untrusted publishers. Indexed bootstrap, bounded gap recovery, polling, and durable coverage checks remain mandatory in both modes.
