# ComBox

All-in-one runtime repo for ComBox. This repository contains only runtime config and orchestration.

## What Runs

- `combox-edge-nginx` reverse proxy + TLS (self-signed by default)
- `combox-edge-anubis-*` browser-only anti-scraper protection
- `postgres`, `valkey`, `minio`
- `combox-backend` API
- `combox-app-vue` frontend

## Config

- Copy `.env.example` to `.env` and change secrets (`AUTH_*`, `BOT_TOKEN_PEPPER`, `POSTGRES_PASSWORD`, `MINIO_ROOT_PASSWORD`).
- Service-specific templates are in `env/` if you want to see the full list per service.

## Windows (Docker Desktop)

Prereqs:

- Docker Desktop (WSL2 backend recommended)

Run:

```powershell
cd ComBox
docker compose --env-file .env up -d
```

Stop:

```powershell
docker compose --env-file .env down
```

## Linux (Docker Or Podman)

Docker:

```bash
cd ComBox
docker compose --env-file .env up -d
```

Podman:

```bash
cd ComBox
podman compose --env-file .env up -d
```

## macOS (Docker Desktop Or Colima)

Docker Desktop:

```bash
cd ComBox
docker compose --env-file .env up -d
```

Colima (docker context):

```bash
colima start
cd ComBox
docker compose --env-file .env up -d
```

## NixOS (OCI Containers)

This repo includes an `oci-containers` config for NixOS: `nix/containers.nix`.

Assumptions:

- Runtime files are in `/srv/combox` (this repo contents).
- Environment is in `/etc/combox.env` (use `.env.example` as a base).

Example NixOS configuration snippet:

```nix
{ ... }:
{
  virtualisation.podman.enable = true;
  imports = [ /srv/combox/nix/containers.nix ];
}
```

Apply:

```bash
sudo nixos-rebuild switch
```

## Notes

- Default config disables upstream TLS verification (`EDGE_UPSTREAM_TLS_VERIFY=off`) to avoid mTLS complexity in a one-repo quick start.
- If you enable upstream TLS, you must provide certificates and update edge nginx settings.
  - In compose, you will also need to mount `mtls/` and set `EDGE_UPSTREAM_TLS_*` vars.

## URLs

- App: `https://app.localhost/`
- API: `https://api.localhost/`
- Tools (admin): `https://localhost:9443/`

## License

<a href="./LICENSE">
  <img src=".github/assets/mit-badge.png" width="70" alt="MIT License">
</a>

## Author

[Ernela](https://github.com/Ernous) - Developer;  
[D7TUN6](https://github.com/D7TUN6) - Idea, Developer
