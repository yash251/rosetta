# Rosetta

An [OFREP](https://github.com/open-feature/protocol) gateway for self-hosted [Flagsmith](https://github.com/Flagsmith/flagsmith).

One container that makes Flagsmith speak the OpenFeature Remote Evaluation Protocol, so any stock OpenFeature SDK can evaluate Flagsmith flags and take part in Flagsmith experiments without a Flagsmith SDK in the app.

Work in progress. A full description lands with the first release.

## Try it

You need Docker.

```bash
docker compose up -d
docker compose logs seed
```

That starts self-hosted Flagsmith with Experimentation, the gateway, and a one-off `seed` service that creates demo data through Flagsmith's API. From empty volumes it takes about 40 seconds.

| What | Where | Credentials |
|---|---|---|
| Flagsmith dashboard | http://localhost:8000 | `admin@rosetta.local` / `Rosetta-demo-2026!` |
| Rosetta (OFREP) | http://localhost:8080 | API key `rosetta-demo-key` |
| Polyglot wall | http://localhost:3000 | none |

The API key is the Flagsmith environment key. These are local demo credentials; change the `SEED_*` values at the top of `docker-compose.yml` before the first start if anyone else can reach the stack.

Evaluate a flag:

```bash
curl -s -X POST http://localhost:8080/ofrep/v1/evaluate/flags/headline \
  -H 'X-API-Key: rosetta-demo-key' -H 'Content-Type: application/json' \
  -d '{"context":{"targetingKey":"user-1"}}'
```

The seed creates one flag of each kind (`party_mode`, `headline`, `accent_colour`, `pulse_seconds`, `banner`), a multivariate flag `checkout_button` with a running experiment on it, and a `Purchase` metric. It creates only what is missing and never edits or deletes, so it is safe on every start: flags you changed stay changed, and an experiment you completed is not recreated. `docker compose down -v` wipes everything.

## The polyglot wall

Open http://localhost:3000. Each tile is a separate program reading the same five flags through the gateway, using only a stock OpenFeature SDK and the OFREP provider for its language. These are the languages verified against the gateway:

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

Now change a flag in the Flagsmith dashboard (project "Polyglot Demo", environment "Demo") and watch every tile follow within a couple of seconds, with no reload:

- `accent_colour`: any hex colour, such as `#00b894`, repaints the tiles.
- `headline`: the large text on each tile.
- `party_mode`: switch it on.
- `pulse_seconds`: how fast the tiles pulse; `0` stops them.
- `banner`: a JSON value. Switch the flag off and each client falls back to its own code default.

A tile whose program stops reporting turns grey and is marked stale after six seconds: try `docker compose stop client-node`.

Adding a language is a small program that reads the flags and posts them to the wall: see any folder under `demo/clients/`.

## Run an experiment

```bash
docker compose run --rm experiment
```

This simulates 600 visitors. Each one reads `checkout_button` through the gateway with the stock OpenFeature Node SDK and the community OFREP provider; no Flagsmith SDK is involved. Visitors given the `treatment` variant "purchase" 32% of the time and `control` visitors 20%. The script then asks Flagsmith for the experiment's results and prints them:

```text
Simulated 600 visitors through the OpenFeature SDK:
  control     296 visitors,   56 purchased
  treatment   304 visitors,   95 purchased

Flagsmith's results (all runs so far):
  control      296 enrolled,    56 purchased  (18.9%)
  treatment    304 enrolled,    95 purchased  (31.3%)
  treatment vs control: lift 65.2%  (95% interval 17.4% to 113.0%), chance to win 99.62%
```

The same results are on the Experiments page of the Flagsmith dashboard.

It exits non-zero if evaluation, event delivery or the results fail, so it also serves as an end-to-end smoke test: it checks that the gateway delivered, and Flagsmith stored, exactly the events this run sent. The results themselves cover every run so far. Set `VISITORS` (at least 300) to change the sample size, and `SEED` to repeat the same sequence of purchases with a fresh set of visitors. Flagsmith recomputes results at most once every five minutes, so a second run soon after the first waits before it prints.
