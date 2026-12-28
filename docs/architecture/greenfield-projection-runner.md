# Run a compiled application on the greenfield projection service

The runner is a thin, process-owned entry point for the [greenfield service](greenfield-projection-service.md). The application selects trusted definitions at build time; the runner activates the service, and only the service owns admission, state, settlement and the durable owner epoch. There is no default registry, plugin/file/URL loader, hot reload, or Pylons ABI.

Before launching, follow [Rabbit provisioning](greenfield-projection-service.md#provision-rabbit-ingress), including `scripts/check-greenfield-rabbit-provisioning.sh` on **every** serving node. Require a dedicated durable nonpriority classic queue, exclusive consumer and restricted credentials. Interlock topology and policy changes with shutdown; the runner cannot attest to broker settings. Channel or connection loss triggers drain, not reconnect.

## Application entry point

The private workspace import is `@redemeine/projection-transport/runner`. Call it once from the foreground executable:

```typescript
import { runGreenfieldProjectionRunner } from '@redemeine/projection-transport/runner';
import { definitions } from './application-projections.js';

process.exitCode = await runGreenfieldProjectionRunner(definitions);
```

Keep application imports inert and supply the immutable, typed registrations for this release. The runner checks that the registry is nonempty and callbacks have a callable shape; the service checks identifiers, joins and namespace collisions before Rabbit startup. Callback behavior still needs application tests: reducers, identities, selectors and hooks must be synchronous, deterministic and side-effect-free outside staged draft/context edits.

`packages/projection-transport/examples/greenfield` is an explicit example, **not** a production default and **not** included in transport `dist`. The example builds an `Order` summary and a `Sailing` manifest. `Sailing.scheduled` creates a manifest; `Order.amended` supplies `sailingIds`. The many-target join visits candidate IDs and persisted members so an amendment can add a new sailing and remove an old one without a scan. The example runs from the workspace with Node 24 after `pnpm exec turbo run build --filter=@redemeine/projection-transport`:

```sh
node packages/projection-transport/examples/greenfield/main.ts
```

For the image work (`redemeine-jw4s.2`), build the **real application's** entry point as ESM, statically including its actual Order and Sailing registrations. Package that entry and its production dependency closure (including the private workspace packages if externalized). Set `ENTRYPOINT` to exec Node and that entry directly, not a package manager or a shell wrapper. Qualify the actual packaged definition/event binding against the real producer. Use one pre-provisioned permanent **local** owner mount, a restricted service identity, and a loopback probe executed inside the same network namespace; do not publish the health port. The sample is useful for qualification of the runner but is not a substitute for the application artifact or producer contract.

## Configuration

Values below are environment variables on the launched process. Set URI secrets through the platform's secret mechanism, not command-line arguments. See the [service runbook](greenfield-projection-service.md) for permissions, namespace exclusivity, topology, and recovery prerequisites.

| Variable | Required or default |
| --- | --- |
| `REDEMEINE_OWNER_DIRECTORY` | Required; absolute path to the single, permanent, pre-provisioned local epoch directory |
| `REDEMEINE_RABBIT_URI` | Required; `amqp://` or `amqps://` |
| `REDEMEINE_RABBIT_QUEUE`, `REDEMEINE_PARTITION_ID` | Required; dedicated queue and expected producer partition |
| `REDEMEINE_DEAD_LETTER_EXCHANGE`, `REDEMEINE_DEAD_LETTER_ROUTING_KEY` | Required; downstream binding/queue provisioned separately |
| `REDEMEINE_MONGO_URI` | Required; named replica-set discovery URI, not a direct or load-balanced connection |
| `REDEMEINE_MONGO_DATABASE` | Required; reserved database name, not inferred from the URI; at most 63 UTF-8 bytes |
| `REDEMEINE_ENGINE_COLLECTION` | `engine`; separate from all registered views/history |
| `REDEMEINE_MONGO_TIMEOUT_MS` | `5000`; per-operation deadline, range 1–300000 |
| `REDEMEINE_MAX_MESSAGE_BYTES` | `65536`; range 1–67108864 |
| `REDEMEINE_HEALTH_PORT` | `8080`; TCP 1–65535 on IPv4 loopback only |
| `REDEMEINE_STARTUP_MS`, `REDEMEINE_DRAIN_MS` | `30000` each; range 1–300000 |

Use a portable MongoDB database name. The runner rejects empty names, control characters, spaces, and any of `/ \ . " $ * < > : | ?` before acquiring the owner epoch or opening Rabbit. Non-ASCII names can be used within the byte limit. This check is local; it does not check whether the database exists or is reachable.

Set the supervisor's termination grace period above the drain deadline. Do not automatically restart a failed runner on nonzero exit; treat it as requiring an operator decision. Keep driver/runtime diagnostic tracing disabled in production; the runner refuses `MONGODB_LOG_*` settings. Runner messages use fixed outcome codes, setting names, known pause kinds and rejection categories, not input values, exception text, broker metadata, or payloads.

After an individual non-requeue NACK returns for invalid ingress, stderr reports `projection-runner: rejected (malformed)`, `projection-runner: rejected (oversize)` or `projection-runner: rejected (wrong_partition)`. These lines do not confirm broker receipt or DLX routing. Monitor the dead-letter queue independently. Rejection does not dispatch, withdraw readiness or stop the runner. A throwing NACK emits no rejection line; the existing settlement uncertainty or dominant processing pause controls shutdown.

## Readiness, signals and exits

`GET /live` answers `200` while the local HTTP server responds. `GET /ready` answers `200` only after local Rabbit consumer activation, and `503` during startup and drain. These bounded endpoints report in-memory phase only. They do not prove Mongo availability, delivery continuity, upstream coverage, or broker management state. There are no additional database or broker probes, ownership files, or per-message I/O from the host.

SIGTERM and SIGINT immediately withdraw readiness and request service shutdown: close admission, drain the admitted turn, then close and hand off only if the service can do so safely. Unexpected channel loss or consumer cancellation also initiates drain; there is no auto-reconnect. A clean inherited pause never starts Rabbit. A clean runtime pause exits after syncing the pause file; a successor using the same directory still refuses live admission. This unattended executable exposes no administrative interface and does not resolve an uncertain mutation in-process. Use the separate, explicitly supervised service workflow if retaining a live session for original commit resolution is a prerequisite. Never edit or move epoch files to force startup.

| Exit | Meaning |
| --- | --- |
| `0` | Signal followed by a clean, unpaused handoff |
| `1` | Startup, health listener, or consumer failed; inspect deployment state before restarting |
| `2` | Invalid runner configuration or registry callback shape |
| `3` | Clean paused handoff; requires the service runbook's explicit offline procedure |
| `4` | Unresolved turn or failed shutdown; do not infer release or write outcome |
| `5` | Startup/drain deadline; hard process exit, no authority to release an epoch |

The executable checks are part of the transport package tests and the [real-stack qualification](greenfield-projection-qualification.md). They use the example composition and do not qualify an image or external publisher.
