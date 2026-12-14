# AGENTS.md — ComBox

This root repo is **runtime config and orchestration only**. It contains no application source — only `docker-compose.yml`, `env/`, `edge/`, `nix/`, and `.env.example`. Application code lives under `sources/`.

## Source layout (`sources/`)

Each entry is an independent project with its own git history, build tooling, and README. Do real dev work inside the relevant one:

| Dir | Stack | Entrypoint |
|-----|-------|-----------|
| `sources/combox-backend` | Go | `cmd/api/main.go` (`foxixus/combox-backend` image) |
| `sources/combox-api` | TypeScript SDK | `src/index.ts` (re-exports `comboxApi.ts`) / `tsconfig.json` |
| `sources/combox-app-vue` | Vue 3 + Vuetify + webpack | `index.html`, `src/` |
| `sources/combox-edge` | Edge/infra orchestration | `docker-compose.yml`, `nginx/`, `scripts/` |
| `sources/ComBox` | Mirror of this root repo | — |

## Setup (root orchestration)

Copy and edit secrets before any `up`:
```bash
cp .env.example .env   # change AUTH_*, BOT_TOKEN_PEPPER, POSTGRES_PASSWORD, MINIO_ROOT_PASSWORD
docker compose --env-file .env up -d        # podman compose also supported
```
NixOS: import `nix/containers.nix`; runtime files in `/srv/combox`, env in `/etc/combox.env`.

## Per-project dev commands

- **backend (Go)** — `sources/combox-backend`:
  - `make build` → `go build -o bin/combox-backend ./cmd/api`
  - `make test` → `go test ./...` (unit tests only; e2e tests are excluded).
  - `make run` sources `.env` from this dir — copy `sources/combox-backend/.env.example` to `.env` first.
  - `make edge-up` / `make edge-down` run the backend inside the shared edge Docker network (`combox-edge-core`) and auto-issue mTLS certs via `combox-edge/scripts/init-mtls.sh`. Use this (not `make run`) to test behind the edge proxy.
- **api (TS SDK)** — `sources/combox-api`: `npm run check` (`tsc --noEmit`), `npm run build` (`tsc`). No test script.
- **app-vue** — `sources/combox-app-vue`: `npm run check` (`tsc -b`, build-mode), `npm run lint` (`eslint .`), `npm run build` (webpack + `tsc -b`).
- **edge** — `sources/combox-edge`: `make up/down`, `make validate-strings`, `make reload-nginx`.

## Gotchas

- **`combox-api` is a local file dependency of `combox-app-vue`** (`"combox-api": "file:../combox-api"`). After editing the SDK, rebuild it (`npm run build` in `sources/combox-api`) before app-vue picks up changes.
- **Compose startup validates locale strings.** A `strings-validate` init container runs `edge/scripts/validate_strings.py`, checking every `edge/strings/*.json` against `edge/strings/schema.json`. Nginx will not start until this passes — keep all 8 locale files (en, ru, uk, be, nl, pl, de, ro) valid and schema-complete.
- **Backend e2e tests need live services.** `tests/e2e/*_test.go` carry the `//go:build e2e` tag and require running Postgres/Valkey/MinIO, so `make test` skips them. Run them only with the stack up using `go test -tags e2e ./...`.
- **Backend migrations auto-apply at startup** (`MIGRATIONS_ENABLED=true`, `MIGRATIONS_PATH=/app/migrations`). No separate migrate step is needed for local runs.
- **Edge uses Anubis anti-bot + self-signed TLS by default**; upstream TLS verification is off (`EDGE_UPSTREAM_TLS_VERIFY=off`). Enabling mTLS requires certs and running `sources/combox-edge/scripts/init-mtls.sh`.
- The app frontend default `check` is `tsc -b` (project references), not a single-file typecheck.
