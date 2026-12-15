---
'@redemeine/projection-transport': minor
---

Add the private `@redemeine/projection-transport/greenfield` service entry point for clean Rabbit/Mongo deployments. It composes serialized Rabbit admission, target-local commit dispatch and majority Mongo persistence. A durable, single-host epoch marker interlocks startup and shutdown; a clean paused owner hands off offline, but an unclean epoch is never reopened automatically. The older accepted-baseline adapter is unchanged.
