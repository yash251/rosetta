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

The API key is the Flagsmith environment key. These are local demo credentials; change the `SEED_*` values under the `seed` service in `docker-compose.yml` before the first start if anyone else can reach the stack.

Evaluate a flag:

```bash
curl -s -X POST http://localhost:8080/ofrep/v1/evaluate/flags/headline \
  -H 'X-API-Key: rosetta-demo-key' -H 'Content-Type: application/json' \
  -d '{"context":{"targetingKey":"user-1"}}'
```

The seed creates one flag of each kind (`party_mode`, `headline`, `accent_colour`, `pulse_seconds`, `banner`), a multivariate flag `checkout_button` with a running experiment on it, and a `Purchase` metric. It creates only what is missing and never edits or deletes, so it is safe on every start: flags you changed stay changed, and an experiment you completed is not recreated. `docker compose down -v` wipes everything.
