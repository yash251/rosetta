# Rosetta

An [OFREP](https://openfeature.dev/docs/reference/other-technologies/ofrep/) gateway for self-hosted [Flagsmith](https://github.com/Flagsmith/flagsmith).

One container that makes Flagsmith speak the OpenFeature Remote Evaluation Protocol. Any stock OpenFeature SDK can then evaluate Flagsmith flags, and take part in Flagsmith experiments, without a Flagsmith SDK in the application.

![Seven programs in seven languages showing the same Flagsmith flags](docs/wall.png)

## Why

OpenFeature is the vendor-neutral API for feature flags. OFREP is its wire protocol: one small HTTP API that any flag system can serve, with community-maintained providers for each language. A flag system that serves OFREP works with every one of those providers, with nothing vendor-specific in the application.

Flagsmith does not serve OFREP. The request is [Flagsmith/flagsmith#3617](https://github.com/Flagsmith/flagsmith/issues/3617), open since March 2024. Rosetta is that protocol as a sidecar, in the same way Flagsmith ships its MCP server and Edge Proxy: a stateless container next to your Flagsmith that needs only its URL.

```mermaid
flowchart LR
    A["Your app<br/>OpenFeature SDK + OFREP provider"] -- "OFREP<br/>X-API-Key: environment key" --> R[Rosetta]
    R -- "Flagsmith SDK API<br/>flags, identities, events" --> F[Self-hosted Flagsmith]
```

## Try it

You need Docker.

```bash
git clone https://github.com/yash251/rosetta.git
cd rosetta
docker compose up -d
docker compose logs seed
```

That starts self-hosted Flagsmith with Experimentation, the gateway, the polyglot wall, and a one-off `seed` service that creates demo data through Flagsmith's API. With the images already built it takes about 45 seconds; the first run also has to download and build them.

| What | Where | Credentials |
|---|---|---|
| Flagsmith dashboard | http://localhost:8000 | `admin@rosetta.local` / `Rosetta-demo-2026!` |
| Rosetta (OFREP) | http://localhost:8080 | API key `rosetta-demo-key` |
| Polyglot wall | http://localhost:3000 | none |

The API key is the Flagsmith environment key. These are local demo credentials; if anyone else can reach the stack, change them in `docker-compose.yml` before the first start: the `SEED_*` values in the `x-demo-credentials` block, and `FLAGSMITH_ENVIRONMENT_KEY` wherever it appears, to match.

Evaluate a flag:

```bash
curl -s -X POST http://localhost:8080/ofrep/v1/evaluate/flags/headline \
  -H 'X-API-Key: rosetta-demo-key' -H 'Content-Type: application/json' \
  -d '{"context":{"targetingKey":"user-1"}}'
```

```json
{"key":"headline","reason":"STATIC","variant":"default","metadata":{"enabled":true,"featureId":2,"featureType":"STANDARD","flagsmithReason":"STATIC"},"value":"Hello from Flagsmith"}
```

The seed creates one flag of each kind (`party_mode`, `headline`, `accent_colour`, `pulse_seconds`, `banner`), a multivariate flag `checkout_button` with a running experiment on it, and a `Purchase` metric. It creates only what is missing, so it is safe on every start: flags you changed stay changed, and an experiment you completed is not recreated. `docker compose down -v` wipes everything.

## Use it from your application

Install the OpenFeature SDK and the OFREP provider for your language, point the provider at Rosetta, and send your Flagsmith environment key as the API key. Nothing else in your code knows about Flagsmith.

Node.js:

```js
import { OpenFeature } from "@openfeature/server-sdk";
import { OFREPProvider } from "@openfeature/ofrep-provider";

await OpenFeature.setProviderAndWait(
  new OFREPProvider({ baseUrl: "http://localhost:8080", headers: [["X-API-Key", "rosetta-demo-key"]] }),
);
const client = OpenFeature.getClient();

const headline = await client.getStringValue("headline", "fallback", { targetingKey: "user-1", plan: "pro" });
```

Python:

```python
from openfeature import api
from openfeature.contrib.provider.ofrep import OFREPProvider
from openfeature.evaluation_context import EvaluationContext

api.set_provider(OFREPProvider("http://localhost:8080", headers_factory=lambda: {"X-API-Key": "rosetta-demo-key"}))
client = api.get_client()

headline = client.get_string_value("headline", "fallback", EvaluationContext("user-1", {"plan": "pro"}))
```

Working programs for the browser, Go, .NET, Java and Rust are under `demo/wall` and `demo/clients`.

The key can be sent as `X-API-Key` or as `Authorization: Bearer`. The gateway stores no keys, so one instance serves every environment of a Flagsmith installation.

## How Flagsmith flags become OpenFeature flags

A Flagsmith flag is two things at once: an on/off switch and an optional value. An OpenFeature flag has exactly one typed value. Rosetta maps them like this:

| Flagsmith flag | What the OpenFeature client gets |
|---|---|
| No value | A boolean: the switch itself |
| Has a value, switched on | The value, with its type kept |
| Has a value, switched off | Its own code default, with reason `DISABLED` |

- **`<flag>.enabled`** always returns the switch as a boolean, so one flag can both gate a feature and configure it.
- **Types.** Flagsmith's integers and booleans stay numbers and booleans. A string holding a JSON object becomes an object. JSON arrays and numeric strings stay strings.
- **Context.** `targetingKey` becomes the Flagsmith identity, so identity overrides, segments and percentage splits apply. Every other context property becomes a trait: nested objects are flattened with dots (`company.plan`), arrays are JSON-encoded and nulls are skipped. A value Flagsmith could not store, such as a string over 2,000 characters, is answered with `INVALID_CONTEXT`. Without a `targetingKey` you get the environment's default flag state.
- **Reason.** `STATIC`, `TARGETING_MATCH` or `SPLIT`, from how Flagsmith decided; `DISABLED` for the code-default case above; `UNKNOWN` for a Flagsmith reason the gateway does not recognise. Flagsmith's full reason is in `metadata.flagsmithReason`, and the switch is in `metadata.enabled`.
- **Variant.** Flagsmith's variant key when there is one (`control`, or the key of a multivariate option). Otherwise `enabled`, `disabled` or `default`: the protocol makes the variant optional, but some providers refuse an evaluation without it.
- **Errors.** An unknown flag is `FLAG_NOT_FOUND` (404), a malformed request `PARSE_ERROR` or `INVALID_CONTEXT` (400), a rejected key 401, and Flagsmith's rate limit is passed on as 429 with `Retry-After`.

Bulk evaluation (`POST /ofrep/v1/evaluate/flags`) returns every flag with an `ETag`, and answers `304` to a matching `If-None-Match`, which is what browser providers poll with.

## Experiments

An application that only has an OpenFeature SDK can take part in a Flagsmith experiment.

- **Exposures are automatic.** When a single-flag evaluation for an identity resolves to an experiment variant, Rosetta records the `$flag_exposure` event Flagsmith needs, as Flagsmith's own SDKs do. Each gateway process records the same identity and variant once, however often the flag is read; a repeat after a restart, or from a second instance, is harmless because Flagsmith counts each identity once.
- **Bulk evaluation records nothing**, because it fetches flags the user may never see. A client that evaluates in bulk reports an exposure when it shows the flag:

  ```bash
  curl -s -X POST http://localhost:8080/rosetta/v1/exposures \
    -H 'X-API-Key: rosetta-demo-key' -H 'Content-Type: application/json' \
    -d '{"flagKey":"checkout_button","context":{"targetingKey":"user-1"}}'
  ```

- **Conversions** go to a tracking endpoint. The event name must match the event of a Flagsmith metric, and names starting with `$` are reserved:

  ```bash
  curl -s -X POST http://localhost:8080/rosetta/v1/track \
    -H 'X-API-Key: rosetta-demo-key' -H 'Content-Type: application/json' \
    -d '{"event":"purchase","context":{"targetingKey":"user-1"},"value":49.5}'
  ```

Events are buffered in memory and delivered to Flagsmith in batches every second. While Flagsmith is unreachable or failing they are kept, in order, and retried with a growing delay. Events are dropped in three cases: Flagsmith refuses them outright (for example, the environment has no events store), the buffer is full (100,000 events, oldest first), or the process stops while Flagsmith is down. On shutdown the gateway makes one last delivery attempt.

`GET /health` shows how many events were accepted, delivered and dropped. To deliver immediately, for example before reading results in a script:

```bash
curl -s -X POST http://localhost:8080/rosetta/v1/flush -H 'X-API-Key: rosetta-demo-key'
```

### Run one

```bash
docker compose run --rm experiment
```

This simulates 600 visitors. Each one reads `checkout_button` through the gateway with the stock OpenFeature Node SDK and the community OFREP provider; no Flagsmith SDK is involved. Visitors given the `treatment` variant "purchase" 32% of the time and `control` visitors 20%. The script then asks Flagsmith for the experiment's results and prints them:

```text
Simulated 600 visitors through the OpenFeature SDK:
  control     304 visitors,   66 purchased
  treatment   296 visitors,  106 purchased
  772 events delivered by Rosetta and stored by Flagsmith (600 exposures + 172 purchases)

Flagsmith's results (all runs so far):
  control      304 enrolled,    66 purchased  (21.7%)
  treatment    296 enrolled,   106 purchased  (35.8%)
  treatment vs control: lift 64.9%  (95% interval 21.6% to 108.3%), chance to win 99.83%
```

The same results are on the Experiments page of the Flagsmith dashboard.

It exits non-zero if evaluation, event delivery or the results fail, so it also serves as an end-to-end smoke test: it checks that the gateway delivered, and Flagsmith stored, exactly the events this run sent. The results themselves cover every run so far. To change the sample size, set `VISITORS` (at least 300) in your shell: `VISITORS=900 docker compose run --rm experiment`. `SEED` repeats the same sequence of purchases with a fresh set of visitors. Flagsmith recomputes results at most once every five minutes, so a second run soon after the first waits before it prints.

## The polyglot wall

Open http://localhost:3000. The large tile is the page itself and each row beside it is another program. Every one is a separate program reading the same five flags through the gateway, using only a stock OpenFeature SDK and the OFREP provider for its language. These are the languages verified against the gateway:

| Tile | OpenFeature SDK | OFREP provider |
|---|---|---|
| Browser (the page itself) | `@openfeature/web-sdk` 1.10 | `@openfeature/ofrep-web-provider` 0.4 |
| Node.js | `@openfeature/server-sdk` 1.23 | `@openfeature/ofrep-provider` 0.2 |
| Python | `openfeature-sdk` 0.10 | `openfeature-provider-ofrep` 0.3 |
| Go | `github.com/open-feature/go-sdk` 1.20 | `go-sdk-contrib/providers/ofrep` 0.1 |
| .NET | `OpenFeature` 2.14 | `OpenFeature.Providers.Ofrep` 0.1 |
| Java | `dev.openfeature:sdk` 1.23 | `dev.openfeature.contrib.providers:ofrep` 0.0.2 |
| Rust | `open-feature` 0.3 | `open-feature-ofrep` 0.1 |

The browser evaluates every flag in one bulk request and then polls with the ETag. The others evaluate flag by flag, every two seconds.

`docker compose up -d` starts the browser, Node.js, Python and Go tiles. The .NET, Java and Rust tiles take a few minutes to build the first time, so they start when you ask for them:

```bash
docker compose --profile more-languages up -d
```

Now change a flag in the Flagsmith dashboard (project "Polyglot Demo", environment "Demo") and watch every tile follow within a few seconds, with no reload:

- `accent_colour`: any hex colour, such as `#00b894`, repaints the large tile and the bar on each row.
- `headline`: the large text on the tile and the first line of each row.
- `party_mode`: switch it on.
- `pulse_seconds`: how fast the colour pulses; `0` stops it.
- `banner`: a JSON value. Switch the flag off and each client falls back to its own code default.

A tile whose program stops reporting turns grey and is marked stale after six seconds: try `docker compose stop client-node`.

Adding a language is a small program that reads the flags and posts them to the wall: see any folder under `demo/clients/`.

## Add it to your own Flagsmith

Rosetta is one service next to the Flagsmith you already run. In a compose file:

```yaml
  rosetta:
    image: ghcr.io/yash251/rosetta:0.1.0
    restart: unless-stopped
    environment:
      FLAGSMITH_API_URL: http://flagsmith:8000/api/v1
    ports:
      - 8080:8080
```

To build it from source instead of pulling the image, replace the `image` line with `build: https://github.com/yash251/rosetta.git#main:gateway`.

It keeps nothing on disk and holds no keys, so you can run several behind a load balancer. The only state is the in-memory buffer of events not yet delivered. For experiments, the environment needs an events store: in the Flagsmith dashboard, Environment Settings, Warehouse, choose "Flagsmith database".

### Configuration

| Variable | Default | What it does |
|---|---|---|
| `FLAGSMITH_API_URL` | `http://localhost:8000/api/v1` | Flagsmith's SDK API |
| `FLAGSMITH_EVENTS_URL` | `<FLAGSMITH_API_URL>/events` | Where experiment events go; set it to use a separate ingestion service |
| `PORT` | `8080` | Port the gateway listens on |
| `ROSETTA_AUTO_EXPOSURES` | `true` | Record an exposure when an experiment flag is read; `false` leaves it to `/rosetta/v1/exposures` |
| `ROSETTA_TRANSIENT_IDENTITIES` | `false` | `true` evaluates identities without storing them or their traits in Flagsmith |
| `ROSETTA_CORS_ORIGIN` | `*` | Origin allowed to call the gateway from a browser |
| `ROSETTA_EVENT_FLUSH_INTERVAL_MS` | `1000` | How often buffered events are delivered |
| `ROSETTA_UPSTREAM_TIMEOUT_MS` | `10000` | How long one request to Flagsmith may take |

### Endpoints

| Endpoint | Purpose |
|---|---|
| `POST /ofrep/v1/evaluate/flags/{key}` | OFREP: evaluate one flag |
| `POST /ofrep/v1/evaluate/flags` | OFREP: evaluate every flag, with `ETag` |
| `POST /rosetta/v1/exposures` | Record an experiment exposure |
| `POST /rosetta/v1/track` | Record a conversion event |
| `POST /rosetta/v1/flush` | Deliver buffered events now |
| `GET /health` | Liveness and event delivery counters |

## How Flagsmith is used

Everything here runs on open-source, self-hosted Flagsmith, started from Flagsmith's own `docker-compose.yml` with nothing changed.

- **Flags and remote config.** Each evaluation is a call to Flagsmith's SDK API: `/identities/` when there is a targeting key, so segments, identity overrides and percentage splits are decided by Flagsmith; `/flags/` otherwise. The gateway never evaluates rules itself, so a client always gets what a Flagsmith SDK would.
- **Multivariate flags.** `checkout_button` is a multivariate flag whose option carries a variant key; Flagsmith assigns each identity a variant and the gateway passes it on.
- **Experimentation.** The seeded experiment, its metric and its results are Flagsmith's. Exposure and conversion events go to Flagsmith's events API and are stored in Flagsmith's own database, connected as the environment's warehouse. The verdict the experiment run prints is read back from Flagsmith's results API.
- **Admin API.** The seed creates the organisation, project, environment, flags, warehouse connection, metric and experiment through Flagsmith's REST API, so the setup is repeatable from empty volumes.

## What is verified, and what is not

Verified, against self-hosted Flagsmith in Docker:

- The seven SDK and provider pairs in the table above read boolean, string, number and object flags, follow flag changes, and fall back to their code default when a flag with a value is switched off.
- A whole experiment through the gateway: 600 visitors, with the events the gateway delivered and Flagsmith stored matching exactly, and Flagsmith reporting the planted winner.
- Every response body in the gateway's tests is validated against the official OFREP OpenAPI document, vendored unmodified in `gateway/test`.
- Every command in this README, from `docker compose down -v`, except pulling the published image: the compose snippet under "Add it to your own Flagsmith" was run with the image built locally from the same Dockerfile.

Not verified, or not built:

- **Flagsmith Cloud and the Edge API.** It should work by changing `FLAGSMITH_API_URL`, but it has not been tried.
- **A separate ingestion service or warehouse** (`FLAGSMITH_EVENTS_URL`). Only Flagsmith's own database has been used as the events store.
- **Other languages.** Providers exist for Ruby, Swift and Kotlin; none has been run against the gateway.
- **Load.** There is no cache: every evaluation is one request to Flagsmith, and nothing has been measured.
- **Change notifications.** OFREP's event streams are not implemented; clients poll.
- **Kubernetes.** There is no Helm chart.

Known rough edges:

- A switched-off flag with a value is answered with no value, which the protocol defines as "use the code default". Every provider tried does fall back to its default, but the Java and Rust providers report that fallback as an error.
- The variant names `enabled`, `disabled` and `default` are Rosetta's. A Flagsmith variant key with one of those names cannot be told apart from them.
- The OFREP document lists the value types under `oneOf`, which no response can satisfy, because one of the listed schemas accepts anything. The tests check the value as "one of the five types, or absent" instead.

## Development

```bash
cd gateway
npm ci
npm test            # 60 tests, with a fake Flagsmith behind the HTTP interface
npm run typecheck
npm run dev         # runs against FLAGSMITH_API_URL, default http://localhost:8000/api/v1
```

The gateway is TypeScript, needs Node 20 or later, and is built and tested on Node 24. Its code is under `gateway/src`: the pure mapping between the two models, a Flagsmith client, the event sink, the HTTP routes, configuration, and the server entry point.

## Licence

Apache-2.0.
