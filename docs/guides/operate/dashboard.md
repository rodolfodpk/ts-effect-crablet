# See it on a dashboard

*Guide · operators · [Monitor it](monitor-it.md), Docker · 20 minutes*

[← All guides](../../README.md#operate-tasks-while-running-it)

A Grafana dashboard and alert rules for a Crablet application, fed by OpenTelemetry: the poller and its consumers (lag, status, leader), failures, the write side and storage.
You can try it in two minutes with the wallet example, then wire the same three things into your own application.

## Try it

You need Docker and Node. From the repository root:

```bash
docker compose -f ops/compose.yaml up -d
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 node examples/wallet-example-app/src/index.ts
node examples/wallet-example-app/scripts/load.ts            # in a second terminal; --rate 250 makes the views fall behind
```

Open <http://localhost:3000> (user `admin`, password `admin`) and choose the **Crablet** dashboard. The compose file starts Postgres and `grafana/otel-lgtm`, one image holding an
OpenTelemetry Collector, Prometheus, Tempo, Loki and Grafana, with the dashboard and the alert rules mounted in. It is for trying things, not a production topology.
`docker compose -f ops/compose.yaml down -v` removes it.

The example sends nothing unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set. Its first start applies the schema to the empty database; later starts leave it alone.

## What the dashboard shows

| Row | Answers | From |
|---|---|---|
| Is everything healthy? | how many processors are `FAILED` or paused, how many modules have lost their leader, how many processors report | `crablet.poller.status`, `crablet.poller.leadership` |
| How is it doing right now? | throughput, command p95, how far behind the slowest processor is, events waiting, conflict retries, failed attempts, coloured where to look | `crablet.command.*`, `crablet.poller.lag_*` |
| Who leads, and who is behind? | a tile with the pod that leads each **module** (views, automations, outbox, deadlines: one leader lock per module; red when none does), how many times a module changed hands in the range, and a **timeline of who led what**, so the history of the leaders is on the screen, not only the present one; then the status of each processor | `crablet.poller.leadership`, `crablet.poller.status` |
| Are the consumers keeping up? | lag in events and in seconds per processor, throughput, idle polls, backoff | `crablet.poller.lag_*`, `cursor_position` |
| Is it failing? | failures and times of views, automations and the outbox; deadlines fired by outcome; stored events nobody can read | `crablet.view.*`, `crablet.automation.*`, `crablet.outbox.*`, `crablet.deadlines.fired`, `crablet.eventstore.decoding_failures` |
| The write side | appends, contention, command and append times, reads that waited for views | `crablet.command.*`, `crablet.eventstore.*`, `crablet.read.consistency.*` |
| Storage | table sizes, rows, bytes per event | `crablet.storage.*` |

A gauge keeps its last value after its pod is gone (Prometheus holds it for about five minutes), so the panels that read the current state ignore samples older than the variable **A gauge is stale after (s)** (120 by default, more than the OTLP
export interval of 60 s; with an exporter that sends every 5 s, 20 drops a dead pod's values at once). Annotations draw on every graph the leader changes and, in the lab, each fault the chaos page makes (tagged `chaos`).

Lag is the events a processor **selects** that are waiting after its cursor, and the age of the first of them: it is zero for a consumer of a rare event type that has everything, however far
the end of the log is ([Monitor it](monitor-it.md#are-the-consumers-keeping-up)). The six alert rules (a processor `FAILED`, a module with no leader, a consumer more than five minutes behind, failing
handlers, stored events that cannot be read, bytes per event) are in `ops/grafana/alerts.yaml`; their thresholds are constants there.

## Put it in your application

Three things, all in the example's entry point.

**1. Export over OTLP**, only when an endpoint is configured: `Crablet.observability` (`@crablet/app`), from the standard variables
(`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME`, `OTEL_SERVICE_INSTANCE_ID`). Effect ships the exporter; nothing to install. Every instance names
itself (`service.instance.id`, by default the host name, the pod name on Kubernetes): without it two instances export the same series and `rate()`
reads 20 to 30 times the real rate. Give it the product (`{ product }`, the one `Crablet.layer` gets): it is exported as `service.namespace`, so
one collector tells a product's deployments (its api, its workers) from another product's.

<!-- file: packages/app/src/Observability.ts#observability -->
```ts
// `Crablet.observability("wallet-example-app", { product: "wallet" })`: the settings read from the configuration, then the exporter. A bad value
// fails the layer with a `ConfigError` naming the variable. Provide it next to the application layer, once, at the top.
export const observability = (serviceName: string, options: ObservabilityOptions = {}): Layer.Layer<never, Config.ConfigError> =>
  Layer.unwrap(Effect.map(Effect.gen(function* () { return yield* observabilityConfig(serviceName); }), (settings) => otlpLayer(settings, options)));
```

Provide it next to your application layer, once: `NodeRuntime.runMain(Effect.provide(Effect.scoped(program), Layer.mergeAll(processes, Crablet.observability("wallet-example-app", { product: settings.options.product }))))`.
Closing the scope flushes what is still buffered.
With it, the metrics, the spans (`crablet.command`, `crablet.eventstore.append`, `crablet.poller.batch`, [Monitor it](monitor-it.md#traces-and-log-context)) and the logs arrive, and a log line carries the trace id of the request that wrote it.

**2. Report the consumers and storage.** `Crablet.processors` and `Crablet.processorsFor` (`@crablet/app`) do it for the modules a process runs, for as long as its layer
lives: the consumer gauges (lag, cursor, status; every 15 seconds, `monitorEvery`) and the storage gauges. The wallet gets them by running
`walletProcesses` ([`processes.ts`](../../../examples/wallet-example-app/src/processes.ts)). A process that runs no module (only `api`) samples none, so a processor whose
leader has died still shows its lag through the standbys, and the queries take the `max`. Without a process that runs a module, the lag, cursor, status and storage
panels stay empty.

## Use your own stack

- **Collector and Prometheus:** point `OTEL_EXPORTER_OTLP_ENDPOINT` at your Collector's OTLP/HTTP port (4318). The queries expect the names Prometheus gives the metrics when they arrive by OTLP: a counter keeps its name
  (`crablet_poller_events_fetched`), a gauge gains `_ratio` (`crablet_poller_lag_events_ratio`), a timer becomes `_milliseconds_bucket`, `_count`, `_sum`. A Collector that renames or adds suffixes
  needs the queries changed.
- **Grafana:** import `ops/grafana/crablet-dashboard.json` (Dashboards > New > Import) and choose your Prometheus data source, or mount it and `ops/grafana/provider.yaml` as provisioning. Mount `ops/grafana/alerts.yaml` under
  `provisioning/alerting/`, and change its `datasourceUid` (`prometheus`) to yours. Do not edit the dashboard JSON: it is generated by `scripts/build-dashboard.ts`, and a test fails if the two differ.
- **Another backend** (Datadog, New Relic, Honeycomb): the metrics and spans arrive over OTLP and the metric names are the same, but the dashboard and alerts are PromQL for Grafana; build the panels from the table above.
- **Several instances:** each reports its own `instance_id`. Nothing needs configuring; the dashboard aggregates with `max`.

## Act on a processor

The dashboard only watches. To pause, resume or reset a processor over HTTP, mount the admin API ([`@crablet/processors-http`](../../../packages/processors-http/README.md), [ADR-0020](../../adr/0020-processors-admin-api.md)); the wallet example does when `WALLET_ADMIN_TOKEN` is set, and it is closed without an authorization you provide. [`tools/processors-admin-ui`](../../../tools/processors-admin-ui/README.md) is a generic page for it: a table of the processors with Pause, Resume and Reset.

## When a panel is red

| You see | Do |
|---|---|
| a processor `FAILED` | read its last error (the progress details of its management service, or the logs, filtered by the `processor` attribute), fix the cause, then reset it: [Monitor it](monitor-it.md#inspect-and-control-processors) |
| a module with no leader | no instance is running that module's processors (a leader that crashed is recognised after two minutes of silence; the alert fires about a minute later); check the instances and [Run it in production](run-in-production.md). [Why leadership is per module](../../concepts/architecture.md#one-lock-per-module-one-leader-per-lock) |
| a consumer behind and rising | the processor is slow or stuck: look at its failures and its backoff; the example's defaults (batch 100, one-second polling) fall behind at a few hundred commands a second, which `load.ts --rate 250` shows |
| stored events that cannot be read | an unsafe event change: [Evolving events](../build/evolving-events.md) |

## What it costs

The sampler runs one small query per processor per interval (15 seconds by default): it counts the processor's pending events up to 100 000 and reads the first one's time. Measured on 2 million events in Postgres 18, that took 0 to 14 ms,
and 97 ms in the worst case (a processor at the start of the log whose selection matches every event, hitting the cap). It reads, never writes.
