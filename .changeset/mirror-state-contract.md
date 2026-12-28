---
"@redemeine/projection": patch
---

Check mirror compatibility against existing state factories and hooks. Compatible views retain their extra fields, and factory-free mirrors still infer the aggregate state. Incompatible state and narrower writable fields now fail type checking.
