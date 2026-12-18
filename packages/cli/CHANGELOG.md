# @redemeine/cli

## 1.0.0-pre.7

### Patch Changes

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`7c687e6`](https://github.com/surikaterna/redemeine/commit/7c687e6072f1f7586a978987674399850bd9d9e8) Thanks [@spralle](https://github.com/spralle)! - Add the definition-only `@redemeine/projection/seed-contract` entry point for runtime integrations, with ESM and CommonJS support. Keep the existing root authoring API unchanged and use its definitions for both runtime dispatch and CLI schema discovery.

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`98a96ac`](https://github.com/surikaterna/redemeine/commit/98a96acf662394a920b0a15ff211a799788fcf60) Thanks [@spralle](https://github.com/spralle)! - Restrict schema registry discovery to projection definitions from `@redemeine/projection`. Private runtime declarations no longer qualify as public projection contracts.

## 1.0.0-pre.6

### Patch Changes

- [#166](https://github.com/surikaterna/redemeine/pull/166) [`f253ffa`](https://github.com/surikaterna/redemeine/commit/f253ffa500e58c2da2b62813f461476c3caf79c7) Thanks [@spralle](https://github.com/spralle)! - Resolve list-, map-, and nested-mounted command and event payload schemas in standalone extract-schemas, and canonical mounted command payloads in schema registries. Preserve authored schema links and canonical payloads rather than pack argument tuples. Event schema IDs use declaration mount paths, independently of wire naming. Registry event catalogs remain root-only.

  Document explicitly building an aggregate and joining generated payload schemas to runtime schemaBindings, checking for missing schema entries and selecting inbound schemas by the compiled wire winner. Preserve authored callable signatures when validating inherited selectors in canonical aggregate registries. Extraction remains compiler-only.

  Recognize package-owned BuiltAggregateResult declarations so ordinary unannotated build exports remain supported after declaration emission, without trusting foreign structural markers.

  Preserve concrete structural generic event payloads at root and mounted paths without relaxing schema-linked generic provenance guards.

## 1.0.0-pre.5

### Patch Changes

- Updated dependencies [[`db9bdf9`](https://github.com/surikaterna/redemeine/commit/db9bdf94a4358a45835dd85c7fbe3ff8ed410892)]:
  - @redemeine/kernel@0.2.0-pre.3

## 1.0.0-pre.4

### Minor Changes

- [#146](https://github.com/surikaterna/redemeine/pull/146) [`3451f44`](https://github.com/surikaterna/redemeine/commit/3451f44ccfb33d872189e5f79e583d30f295ef4f) Thanks [@spralle](https://github.com/spralle)! - Bound schema provenance by resolution-path depth instead of total syntax-node
  count, allowing wide ordinary domain models such as PaymentAttempt to compile.
  Add package-level `redemeine.schemas.maxProvenanceDepth` (default 256, integers
  1–1024), separate from structural `maxDepth`. Apply it consistently to schema
  references, declaration diagnostics, Aggregate/Projection output and registry
  alias reconciliation. Preserve cycle termination, authored-schema protections,
  and fail-before-write behavior. Graph traversal is iterative rather than growing
  the JavaScript call stack with declaration depth.

## 1.0.0-pre.3

### Major Changes

- [#142](https://github.com/surikaterna/redemeine/pull/142) [`87809b6`](https://github.com/surikaterna/redemeine/commit/87809b69f3e5622f8505fa7e89907cdce823aa3c) Thanks [@spralle](https://github.com/spralle)! - Preserve supported TypeScript intersections in generated Zod schemas instead of
  falling back to z.any(). Resolve structural object properties together, preserving
  overlapping constraints and requiredness; use intersections for supported array,
  record and supplied-schema combinations. Unsupported intersection shapes now
  report an error before output files are written.

  Generate consistently formatted source with safe readable keys, deterministic
  sections and schema ordering, source-relative provenance, concise source JSDoc,
  and source comments. Existing map/export names and void payload semantics remain.

  Default schema compilation to zod-first, configured per owning package through
  redemeine.schemas.mode and redemeine.schemas.maxDepth (default 60, range 1–256).
  Types-only projects must explicitly select types-first. Both modes prefer existing
  importable Zod schemas, including recoverable primitive aliases, instead of
  regenerating them. Missing schemas in zod-first and private/unresolvable exports
  fail before writing output. Existing runtime builder signatures are unchanged.

  Support structural readonly arrays/tuples and preserve unknown as z.unknown().
  Reject unresolved types, unsupported shapes, recursion and depth exhaustion rather
  than silently widening to z.any(). Require strictNullChecks for structural fidelity.
  Raw compiler-only JSON is types-first only and refuses recognized authored schema
  references; use linked Zod/registry modules and explicit z.toJSONSchema evaluation
  to preserve those schemas. No application source is executed during extraction,
  and no handwritten application validator is replaced automatically.

## 0.2.0-pre.2

### Patch Changes

- [#123](https://github.com/surikaterna/redemeine/pull/123) [`dce55cd`](https://github.com/surikaterna/redemeine/commit/dce55cd815ad7e1da73858d9fa80b9a0f3f43509) Thanks [@spralle](https://github.com/spralle)! - Keep distinct compiler payload types and generated/imported schema bindings independent, and reject strict-mode restricted scaffold names before writing files.

  Do not memoize depth-truncated alias conversions or their enclosing aliases as
  complete schemas. Later direct payload conversions retain their validation
  regardless of traversal order; the existing bounded-depth fallback remains.

## 0.2.0-pre.1

### Minor Changes

- [#134](https://github.com/surikaterna/redemeine/pull/134) [`f8063f7`](https://github.com/surikaterna/redemeine/commit/f8063f7c91f93ce442697fe61ad64c46d020eebc) Thanks [@spralle](https://github.com/spralle)! - Add compiler-only JSON Schema output to aggregate and projection extract-schemas,
  with draft-7 and draft-2020-12 targets. Keep Zod as the unchanged default. JSON
  conversion resolves structural data intersections without executing application
  or schema modules, diagnoses unsupported/unresolved types before output writes,
  and documents explicit any/unknown and void metadata semantics. CLI publication
  is approved but not yet completed; separately supplied developer artifacts remain
  supported.

### Patch Changes

- [#134](https://github.com/surikaterna/redemeine/pull/134) [`7a318db`](https://github.com/surikaterna/redemeine/commit/7a318db1ea44ba1a3553dc2dba1564560ab313f6) Thanks [@spralle](https://github.com/spralle)! - Declare the CLI's owning repository and package directory so approved publication
  can be qualified against the correct source identity. This metadata-only patch
  combines with the pending CLI feature changeset. Its historical publication hold
  has now been removed following user approval; this does not publish the package
  or bypass reviewed main-source and npm-owner gates.
- Updated dependencies [[`7cf5217`](https://github.com/surikaterna/redemeine/commit/7cf5217b3be22dd81c92892c24bc8b9e017e72a3)]:
  - @redemeine/kernel@0.2.0-pre.2

## 0.2.0-pre.0

### Minor Changes

- [#122](https://github.com/surikaterna/redemeine/pull/122) [`7753647`](https://github.com/surikaterna/redemeine/commit/77536474b3f0c58d3497796778d3040733b276ed) Thanks [@spralle](https://github.com/spralle)! - Introduce a standalone CLI package for domain scaffolding and schema extraction.

### Patch Changes

- [#127](https://github.com/surikaterna/redemeine/pull/127) [`0fac88c`](https://github.com/surikaterna/redemeine/commit/0fac88c5bcaeae48c164556f3a0f70f375233f77) Thanks [@spralle](https://github.com/spralle)! - Resolve the kernel from the workspace during versioning and pack its exact release version. CLI publication remains held pending separate first-release approval.

- Updated dependencies [[`3602d22`](https://github.com/surikaterna/redemeine/commit/3602d22a4961eba06af4712febd14f4248eb36ea)]:
  - @redemeine/kernel@0.2.0-pre.1
