---
'@redemeine/projection-transport': minor
---

Add opt-in `SourceTailPoller` support for queues restricted to trusted publishers of complete, durably persisted Tapeworm commits. Contiguous post-cutover Rabbit deliveries skip indexed source lookups, while default indexed payload verification, bounded gap recovery, polling and durable coverage checks remain available.
