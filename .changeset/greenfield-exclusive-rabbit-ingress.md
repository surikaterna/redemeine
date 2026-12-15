---
"@redemeine/projection-transport": major
---

Fence greenfield Rabbit replacement consumers before they can overtake an unprocessed delivery on a stale broker channel. The worker now requires a dedicated durable, nonpriority classic queue with no Single Active Consumer, and opens an exclusive consumer at prefetch one. Deployments must disable relaxed quorum redeclaration checks on all Rabbit ingress nodes. Incompatible topology and a still-active consumer reject startup; retry is explicit. This tightens the preview deployment and custom lean channel contracts. The indexed worker is unaffected.
