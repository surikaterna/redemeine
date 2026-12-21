---
'@redemeine/projection-transport': major
---

Remove the indexed Rabbit worker, channel and retry receipt, source-tail poller and its options, and the polling-only registered source probe. Standalone Mongo admission always probes source readiness. Hosted delivery does not provide automatic gap repair or indexed admission.
