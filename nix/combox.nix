{
  config,
  pkgs,
  lib,
  ...
}: let
  root = ./..;
  srcRoot = "${root}/sources";
  envFile = "/etc/combox.env";
  netName = "combox";
  netSubnet = "10.90.0.0/24";
  netGateway = "10.90.0.1";

  secret = name: builtins.hashString "sha256" "combox-${name}";
  shortSecret = name: builtins.substring 0 32 (secret name);

  ips = {
    nginx = "10.90.0.2";
    anubis-app = "10.90.0.30";
    anubis-site = "10.90.0.31";
    postgres = "10.90.0.10";
    valkey = "10.90.0.11";
    minio = "10.90.0.12";
    pgweb = "10.90.0.40";
  };

  addHosts =
    [
      "--add-host=host.containers.internal:host-gateway"
    ]
    ++ (lib.mapAttrsToList (name: ip: "--add-host=${name}:${ip}") ips);

  cleanWeb = src:
    lib.cleanSourceWith {
      src = src;
      filter = name: type: let
        base = baseNameOf name;
      in
        !(base
          == "node_modules"
          || base == "dist"
          || base == ".git"
          || lib.hasSuffix ".tsbuildinfo" base
          || lib.hasSuffix ".log" base);
    };

  backendRaw = lib.cleanSource "${srcRoot}/combox-backend";
  apiRaw = cleanWeb "${srcRoot}/combox-api";
  frontendRaw = cleanWeb "${srcRoot}/combox-app-vue";

  srcBundle = pkgs.stdenv.mkDerivation {
    name = "combox-src-bundle";
    dontBuild = true;
    unpackPhase = "true";
    installPhase = ''
      mkdir -p $out
      cp -r ${backendRaw} $out/combox-backend
      cp -r ${apiRaw} $out/combox-api
      cp -r ${frontendRaw} $out/combox-app-vue
    '';
  };

  backendSrc = "${srcBundle}/combox-backend";
  frontendSrc = "${srcBundle}/combox-app-vue";

  goPkg = pkgs.go;
  nodePkg = pkgs.nodejs;

  # The build services are wanted by multi-user.target, so they run on every
  # boot.  Without a stamp that means a full `npm ci`/webpack build (~60 s)
  # and a Go build (~1 s cached, but up to a minute cold) before the site can
  # come up, even when the source bundle did not change.  Keep the build in
  # the boot transaction (so a missing/stale artifact is repaired) but make
  # it a no-op when the current srcBundle was already built successfully.
  backendBuildScript = pkgs.writeShellScript "combox-backend-build" ''
    set -euo pipefail
    stamp=/var/lib/combox/.backend-build-stamp
    src=${lib.escapeShellArg srcBundle}
    if [ "$(cat "$stamp" 2>/dev/null || true)" = "$src" ] \
       && [ -x /var/lib/combox/backend-bin ]; then
      echo "combox-backend-build: sources unchanged, keeping existing binary"
      exit 0
    fi

    rm -rf /var/lib/combox/build-backend
    mkdir -p /var/lib/combox/build-backend
    cp -r ${lib.escapeShellArg backendSrc} /var/lib/combox/build-backend/src
    chmod -R u+w /var/lib/combox/build-backend/src
    cd /var/lib/combox/build-backend/src

    # A nixos-rebuild can kill a previous build while it is downloading Go
    # modules, leaving zero-length files in GOMODCACHE.  Retry once with a
    # clean cache instead of failing the whole boot.
    tmp=/var/lib/combox/.backend-bin.tmp
    rm -f "$tmp"
    if ! ${goPkg}/bin/go build -o "$tmp" ./cmd/api; then
      echo "combox-backend-build: build failed, clearing module cache and retrying" >&2
      ${goPkg}/bin/go clean -modcache
      ${goPkg}/bin/go build -o "$tmp" ./cmd/api
    fi
    mv -f "$tmp" /var/lib/combox/backend-bin
    printf '%s\n' "$src" > "$stamp"
  '';

  frontendBuildScript = pkgs.writeShellScript "combox-frontend-build" ''
    set -euo pipefail
    stamp=/var/lib/combox/.frontend-build-stamp
    src=${lib.escapeShellArg srcBundle}
    if [ "$(cat "$stamp" 2>/dev/null || true)" = "$src" ] \
       && [ -d /var/lib/combox/combox-dist ]; then
      echo "combox-frontend-build: sources unchanged, keeping existing dist"
      exit 0
    fi

    rm -rf /var/lib/combox/build-frontend
    mkdir -p /var/lib/combox/build-frontend
    cp -r ${lib.escapeShellArg frontendSrc} /var/lib/combox/build-frontend/combox-app-vue
    cp -r ${lib.escapeShellArg apiRaw} /var/lib/combox/build-frontend/combox-api
    chmod -R u+w /var/lib/combox/build-frontend/combox-app-vue /var/lib/combox/build-frontend/combox-api
    cd /var/lib/combox/build-frontend/combox-app-vue
    ${nodePkg}/bin/npm ci --no-audit --no-fund
    ${nodePkg}/bin/npm run build
    rm -rf /var/lib/combox/combox-dist
    cp -r /var/lib/combox/build-frontend/combox-app-vue/dist /var/lib/combox/combox-dist
    printf '%s\n' "$src" > "$stamp"
  '';

  spaServer = pkgs.writeText "spa-server.py" ''
    import http.server, os, sys
    class SPAHandler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=sys.argv[1], **kw)
        def do_GET(self):
            path = self.translate_path(self.path)
            if os.path.isfile(path):
                return super().do_GET()
            self.path = '/index.html'
            return super().do_GET()
        def log_message(self, *a): pass
    http.server.HTTPServer(('0.0.0.0', int(sys.argv[2])), SPAHandler).serve_forever()
  '';

  envVars = {
    EDGE_BIND_IP = "0.0.0.0";
    EDGE_HTTP_PORT = "80";
    EDGE_HTTPS_PORT = "443";
    EDGE_TOOLS_HTTPS_PORT = "9443";
    EDGE_TLS_DOMAIN = "cb.neome.uk";
    EDGE_SITE_DOMAIN = "cb.neome.uk";
    EDGE_APP_DOMAIN = "_app_unused_";
    EDGE_API_DOMAIN = "_api_unused_";
    EDGE_STATUS_DOMAIN = "status.cb.neome.uk";
    EDGE_DEFAULT_LOCALE = "en";
    EDGE_CLIENT_MAX_BODY_SIZE = "25m";
    EDGE_WS_READ_TIMEOUT = "3600s";
    EDGE_UPSTREAM_TLS_VERIFY = "off";
    EDGE_UPSTREAM_TLS_VERIFY_DEPTH = "2";
    EDGE_UPSTREAM_TLS_TRUSTED_CA = "/etc/letsencrypt/live/cb.neome.uk/fullchain.pem";
    EDGE_UPSTREAM_TLS_CLIENT_CERT = "/etc/letsencrypt/live/cb.neome.uk/fullchain.pem";
    EDGE_UPSTREAM_TLS_CLIENT_KEY = "/etc/letsencrypt/live/cb.neome.uk/privkey.pem";
    EDGE_BACKEND_TLS_SNI = "combox-backend";
    EDGE_APP_TLS_SNI = "combox-app-vue";
    EDGE_SITE_TLS_SNI = "combox-app-vue";
    EDGE_UPSTREAM_TRIES = "3";
    EDGE_UPSTREAM_TRIES_TIMEOUT = "5s";
    EDGE_RATE_LIMIT_RPS = "30r/s";
    EDGE_RATE_LIMIT_BURST = "60";
    EDGE_WEB_RATE_LIMIT_RPS = "12r/s";
    EDGE_WEB_RATE_LIMIT_BURST = "48";
    EDGE_BROWSER_PROTECTION_ENABLED = "true";
    EDGE_PRIVATE_CORS_ORIGIN_REGEX = "^https?://[^/]+$";
    EDGE_PRIVATE_CORS_ALLOW_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
    EDGE_PRIVATE_CORS_ALLOW_HEADERS = "Authorization, Content-Type, Accept, Cache-Control, Pragma, X-Requested-With, X-Client-Locale, X-Request-ID";
    EDGE_PUBLIC_CORS_ALLOW_ANY = "true";
    EDGE_PUBLIC_CORS_ORIGIN_REGEX = "^https?://[^/]+$";
    EDGE_PUBLIC_CORS_ALLOW_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
    EDGE_PUBLIC_CORS_ALLOW_HEADERS = "Authorization, Content-Type, Accept, Cache-Control, Pragma, X-Requested-With, X-Client-Locale, X-Request-ID";
    EDGE_MAINTENANCE_MODE = "false";
    VPN_CIDR = "10.0.0.0/24";
    VPN_DOCKER_CIDR = "10.90.0.0/24";

    BACKEND_UPSTREAM = "host.containers.internal:8080";
    APP_UPSTREAM = "host.containers.internal:4173";
    SITE_UPSTREAM = "host.containers.internal:4173";
    BACKEND_SERVERS = "server host.containers.internal:8080;";
    APP_SERVERS = "server host.containers.internal:4173;";
    SITE_SERVERS = "server host.containers.internal:4173;";
    ADMIN_UI = "pgweb";
    LOGS_UI_UPSTREAM = "status:8080";

    ANUBIS_SITE_UPSTREAM = "http://${ips.anubis-site}:8923";
    ANUBIS_APP_UPSTREAM = "http://${ips.anubis-app}:8923";
    PGWEB_UPSTREAM = "${ips.pgweb}:8081";
    AUTHELIA_UPSTREAM = "127.0.0.1:1";
    WIREGUARD_UPSTREAM = "127.0.0.1:1";
    STATUS_UPSTREAM = "127.0.0.1:1";

    POSTGRES_DB = "chat";
    POSTGRES_USER = "chat";
    POSTGRES_PASSWORD = shortSecret "postgres-password";
    POSTGRES_DSN = "postgres://chat:${shortSecret "postgres-password"}@${ips.postgres}:5432/chat?sslmode=disable";

    VALKEY_PASSWORD = "";
    VALKEY_DB = "0";
    VALKEY_ADDR = "${ips.valkey}:6379";

    MINIO_ROOT_USER = "minioadmin";
    MINIO_ROOT_PASSWORD = shortSecret "minio-password";
    MINIO_BUCKET = "chat-media";
    MINIO_PUBLIC_BASE_URL = "https://cb.neome.uk/chat-media";
    MINIO_SECURE = "false";
    MINIO_REGION = "us-east-1";
    MINIO_SSE_MODE = "s3";
    MINIO_KMS_SECRET_KEY = "minio-key:vGKcAizi8RAcT3bZ0SSq+dpV5q5xTAULErB4Q2DPvis=";
    MINIO_API_INTERNAL = "${ips.minio}:9000";

    APP_ENV = "production";
    HTTP_ADDRESS = ":8080";
    TLS_ENABLED = "false";
    HTTP_READ_TIMEOUT = "10s";
    HTTP_WRITE_TIMEOUT = "15s";
    HTTP_SHUTDOWN_TIMEOUT = "15s";
    READY_TIMEOUT = "2s";
    DEFAULT_LOCALE = "en";

    AUTH_ACCESS_SECRET = shortSecret "auth-access";
    AUTH_REFRESH_SECRET = shortSecret "auth-refresh";
    AUTH_EMAIL_VERIFY_ENABLED = "true";
    AUTH_EMAIL_CODE_TTL = "10m";
    AUTH_EMAIL_CODE_MAX_ATTEMPTS = "5";
    # Injected at runtime from sops by
    # hosts/server/modules/production/combox.nix. Never hard-code this value.
    RESEND_API_KEY = "";
    RESEND_FROM = "Combox <combox@neome.uk>";
    RESEND_BASE_URL = "https://api.resend.com";
    GIPHY_API_KEY = "";
    BOT_TOKEN_PEPPER = shortSecret "bot-token-pepper";
    AUTH_ACCESS_TTL = "15m";
    AUTH_REFRESH_TTL = "720h";
    MIGRATIONS_ENABLED = "true";
    MIGRATIONS_PATH = "${backendSrc}/migrations";
    STRINGS_PATH = "${backendSrc}/strings";

    NODE_ENV = "production";
    HOST = "0.0.0.0";
    PORT = "4173";
    PUBLIC_API_BASE_URL = "https://cb.neome.uk/api/private/v1";
    PUBLIC_WS_BASE_URL = "wss://cb.neome.uk/api/private/v1/ws";

    # Calls: coturn runs on this host (host network) and shares its REST API
    # secret with the backend so ICE credentials stay time-limited.
    # rt.neome.uk must resolve to the public IP with proxy OFF (DNS-only):
    # Cloudflare proxies HTTP but would swallow UDP/TCP media traffic.
    CALLS_ENABLED = "true";
    CALLS_STUN_URLS = "stun:rt.neome.uk:3478";
    CALLS_TURN_URLS = "turn:rt.neome.uk:3478?transport=udp,turn:rt.neome.uk:3478?transport=tcp";
    CALLS_TURN_SECRET = shortSecret "calls-turn";
    CALLS_TURN_CREDENTIAL_TTL = "12h";
    CALLS_MESH_LIMIT = "2";
    CALLS_MAX_PARTICIPANTS = "200";
    # Host-side UDP range the SFU binds for media; must be port-forwarded.
    CALLS_ICE_PORT_MIN = "50000";
    CALLS_ICE_PORT_MAX = "50099";
    CALLS_ALLOW_LOOPBACK = "false";
  };

  envFileContent = lib.concatStringsSep "\n" (
    lib.mapAttrsToList (name: value: "${name}=${value}") envVars
  );

  networkOpts = ["--network=${netName}"];

  infraImages = [
    "python:3.12-alpine"
    "nginx:1.27-alpine"
    "ghcr.io/techarohq/anubis:latest"
    "alpine:3.21"
    "postgres:16-alpine"
    "valkey/valkey:8.1.4-alpine"
    "docker.io/elestio/minio@sha256:25348a257f1ece1b192f25f6cd9854618fa86422ac87b494b5d4e629c556d4bd"
    "sosedoff/pgweb:latest"
    "coturn/coturn:4.6.3-alpine"
  ];
in {
  virtualisation.podman = {
    enable = true;
    autoPrune.enable = true;
    dockerCompat = true;
    defaultNetwork.settings.dns_enabled = true;
  };
  virtualisation.oci-containers.backend = "podman";

  users.users.combox = {
    isSystemUser = true;
    group = "combox";
    home = "/var/lib/combox";
  };
  users.groups.combox = {};

  environment.etc."combox.env".text = envFileContent;

  environment.etc."combox-minio-kms".text = "minio-key:vGKcAizi8RAcT3bZ0SSq+dpV5q5xTAULErB4Q2DPvis=";

  # cb.neome.uk certificate, issued by Let's Encrypt over HTTP-01 (ACME
  # account email and acceptTerms are set next to caddy in site.nix, which
  # also terminates public TLS for this domain via useACMEHost). The edge
  # nginx container below mounts this directory at the path its config
  # template expects, and its run-nginx.sh watcher reloads nginx whenever the
  # files are renewed.
  security.acme.certs."cb.neome.uk".webroot = "/var/lib/acme/acme-challenge";

  # The container bind-mounts the certificate, so it must exist before the
  # container starts (acme-*.service also plants the preliminary self-signed
  # files on a fresh system, keeping nginx from failing to boot).
  systemd.services.podman-nginx = {
    after = ["acme-cb.neome.uk.service"];
    wants = ["acme-cb.neome.uk.service"];
    serviceConfig = {
      # The edge template wants certbot's privkey.pem, so a single file is
      # bind-mounted from key.pem on top of it, inside the ACME directory.
      # podman creates a missing bind target itself - as root - and then the
      # ACME renew unit dies on its `chmod -R out` with "Operation not
      # permitted", even though the certificate was issued successfully.
      # Own that anchor file as acme:caddy before podman sets up its mounts
      # (this also repairs a root-owned leftover from an earlier start).
      ExecStartPre = [
        "+${pkgs.writeShellScript "combox-acme-privkey-anchor" ''
          d=/var/lib/acme/cb.neome.uk
          [ -d "$d" ] || exit 0
          f="$d/privkey.pem"
          [ -e "$f" ] || : > "$f"
          chown acme:caddy "$f"
        ''}"
      ];
    };
  };

  networking.firewall = {
    allowedTCPPorts = [80 443 9443 3478];
    allowedUDPPorts = [80 443 9443 3478];
    # TURN relay allocations (coturn) and SFU media ports.
    allowedUDPPortRanges = [
      {
        from = 40000;
        to = 40099;
      }
      {
        from = 50000;
        to = 50099;
      }
    ];
    # NOTE: nftables backend. The old `interfaces."podman+"` form emits
    # `iifname podman+`, which is invalid nft syntax (that's a systemd glob).
    # A quoted `"podman*"` glob is valid nft and covers podman0, combox, ...
    extraInputRules = ''
      iifname "podman*" udp dport 53 accept
      iifname "podman*" tcp dport { 4173, 8080, 18443 } accept
    '';
  };

  systemd.services.combox-resend-proxy = {
    description = "TCP proxy for Resend API (host -> podman network)";
    after = ["network-online.target"];
    wants = ["network-online.target"];
    wantedBy = ["multi-user.target"];
    serviceConfig = {
      ExecStart = "${pkgs.socat}/bin/socat TCP-LISTEN:18443,bind=${netGateway},fork,reuseaddr EXEC:\"${pkgs.nmap}/bin/ncat --ssl api.resend.com 443\"";
      Restart = "always";
      RestartSec = "3";
    };
  };

  systemd.services."podman-network-${netName}" = {
    description = "Ensure podman network ${netName} exists";
    after = ["network-online.target"];
    wants = ["network-online.target"];
    wantedBy = ["multi-user.target"];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = "${pkgs.runtimeShell} -c '${pkgs.podman}/bin/podman network exists ${netName} || ${pkgs.podman}/bin/podman network create ${netName} --subnet ${netSubnet} --gateway ${netGateway}'";
    };
  };

  systemd.services.combox-pull-images = {
    description = "Ensure base images for ComBox infrastructure exist";
    after = ["podman-network-${netName}.service"];
    wants = ["podman-network-${netName}.service"];
    wantedBy = ["multi-user.target"];
    # Pull new/changed images during nixos-rebuild switch, not on the next
    # boot.  The list changes exactly when the ComBox source (and therefore
    # this service definition) changes.
    restartTriggers = infraImages;
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
    preStart = lib.concatStringsSep "\n" (map (
        img: "${pkgs.podman}/bin/podman image exists ${img} || ${pkgs.podman}/bin/podman pull ${img}"
      )
      infraImages);
    # NixOS requires an ExecStart; put a no-op here since the real work is in preStart
    script = "true";
  };

  systemd.services.combox-backend-build = {
    description = "Build ComBox backend from local source";
    after = ["network-online.target"];
    wants = ["network-online.target"];
    wantedBy = ["multi-user.target"];
    restartTriggers = [srcBundle];
    path = [goPkg nodePkg pkgs.coreutils pkgs.gnused pkgs.gnugrep pkgs.gcc pkgs.bash];
    environment = {
      GOCACHE = "/var/lib/combox/go-cache";
      GOPATH = "/var/lib/combox/go-path";
      GOFLAGS = "-mod=mod";
      HOME = "/var/lib/combox";
    };
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      User = "combox";
      StateDirectory = "combox";
      ExecStart = backendBuildScript;
    };
  };

  systemd.services.combox-backend = {
    description = "ComBox backend";
    after = ["combox-backend-build.service" "podman-postgres.service" "podman-valkey.service" "podman-minio.service" "network-online.target"];
    requires = ["combox-backend-build.service"];
    wants = ["network-online.target"];
    wantedBy = ["multi-user.target"];
    restartTriggers = [srcBundle];
    environment = {
      MIGRATIONS_PATH = "${backendSrc}/migrations";
      STRINGS_PATH = "${backendSrc}/strings";
      PATH = lib.mkForce "${pkgs.ffmpeg}/bin:${pkgs.coreutils}/bin:/run/wrappers/bin:/usr/bin:/bin";
    };
    serviceConfig = {
      EnvironmentFile = "${envFile}";
      ExecStart = "/var/lib/combox/backend-bin";
      User = "combox";
      Restart = "on-failure";
      RestartSec = "3s";
      StateDirectory = "combox";
      WorkingDirectory = "/var/lib/combox";
    };
  };

  systemd.services.combox-frontend-build = {
    description = "Build ComBox frontend dist";
    after = ["network-online.target"];
    wants = ["network-online.target"];
    wantedBy = ["multi-user.target"];
    path = [nodePkg pkgs.coreutils pkgs.bash pkgs.typescript];
    environment = {
      npm_config_cache = "/var/lib/combox/npm-cache";
      HOME = "/var/lib/combox";
      PUBLIC_API_BASE_URL = envVars.PUBLIC_API_BASE_URL;
      PUBLIC_WS_BASE_URL = envVars.PUBLIC_WS_BASE_URL;
    };
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      User = "combox";
      StateDirectory = "combox";
      ExecStart = frontendBuildScript;
    };
  };

  systemd.timers.combox-frontend-build = {
    description = "Periodic ComBox frontend rebuild";
    wantedBy = ["multi-user.target"];
    timerConfig = {
      OnCalendar = "hourly";
      Persistent = true;
      RandomizedDelaySec = 300;
    };
  };

  systemd.services.combox-frontend = {
    description = "ComBox frontend static server";
    after = ["combox-frontend-build.service" "network-online.target"];
    requires = ["combox-frontend-build.service"];
    wants = ["network-online.target"];
    wantedBy = ["multi-user.target"];
    serviceConfig = {
      ExecStart = "${pkgs.python3}/bin/python3 ${spaServer} /var/lib/combox/combox-dist 4173";
      User = "combox";
      Restart = "on-failure";
      RestartSec = "3s";
      StateDirectory = "combox";
    };
  };

  virtualisation.oci-containers.containers = {
    strings-validate = {
      image = "python:3.12-alpine";
      cmd = ["python" "edge/scripts/validate_strings.py"];
      workdir = "/workspace";
      volumes = ["${root}:/workspace:ro"];
      autoStart = false;
      extraOptions = networkOpts;
    };

    nginx = {
      image = "nginx:1.27-alpine";
      # Plain `nginx` (the image default) would never see a renewed
      # certificate until the container restarts. run-nginx.sh is mounted
      # below and wraps the image entrypoint with the 60s watcher that
      # reloads nginx whenever the ACME cert files change. It is a store
      # file, so it carries no executable bit - invoke it through sh.
      cmd = ["sh" "/usr/local/bin/run-nginx.sh"];
      dependsOn = [
        "anubis-app"
        "anubis-site"
        "tls-init"
        "postgres"
        "valkey"
        "minio"
      ];
      ports = ["9443:9443"];
      environmentFiles = [envFile];
      environment = {
        EDGE_DNS_RESOLVER = netGateway;
      };
      volumes = [
        "${root}/edge/nginx/default.conf.template:/etc/nginx/templates/default.conf.template:ro"
        "${root}/edge/nginx/run-nginx.sh:/usr/local/bin/run-nginx.sh:ro"
        "${root}/edge/nginx/tools:/usr/share/nginx/html/tools:ro"
        "${root}/edge/nginx/errors:/usr/share/nginx/html/errors:ro"
        "${root}/edge/nginx/maintenance:/usr/share/nginx/html/maintenance:ro"
        "${root}/edge/strings:/usr/share/nginx/html/strings:ro"
        "certbot_www:/var/www/certbot"
        "letsencrypt:/etc/letsencrypt"
        # Real Let's Encrypt files, shadowing whatever the tls-init volume
        # holds at the same path (nested under the volume mount above).
        "/var/lib/acme/cb.neome.uk:/etc/letsencrypt/live/cb.neome.uk:ro"
        # The edge template and EDGE_UPSTREAM_TLS_CLIENT_KEY use the
        # certbot-style privkey.pem name, while NixOS ACME writes key.pem.
        # Bind the key under both names (same inode, so renewals are picked
        # up by the run-nginx.sh reload watcher).
        "/var/lib/acme/cb.neome.uk/key.pem:/etc/letsencrypt/live/cb.neome.uk/privkey.pem:ro"
        "nginx_logs:/var/log/nginx"
      ];
      extraOptions = ["--ip=${ips.nginx}"] ++ addHosts ++ networkOpts;
    };

    anubis-app = {
      image = "ghcr.io/techarohq/anubis:latest";
      environmentFiles = [envFile];
      environment = {
        BIND = ":8923";
        TARGET = "http://${ips.nginx}:8088";
        COOKIE_DYNAMIC_DOMAIN = "true";
        REDIRECT_DOMAINS = "cb.neome.uk";
        DIFFICULTY = "6";
        OG_PASSTHROUGH = "true";
        OG_EXPIRY_TIME = "30m";
        OG_CACHE_CONSIDER_HOST = "true";
        SERVE_ROBOTS_TXT = "false";
      };
      extraOptions = ["--ip=${ips.anubis-app}"] ++ addHosts ++ networkOpts;
    };

    anubis-site = {
      image = "ghcr.io/techarohq/anubis:latest";
      environmentFiles = [envFile];
      environment = {
        BIND = ":8923";
        TARGET = "http://${ips.nginx}:8089";
        COOKIE_DYNAMIC_DOMAIN = "true";
        REDIRECT_DOMAINS = "cb.neome.uk";
        DIFFICULTY = "8";
        OG_PASSTHROUGH = "true";
        OG_EXPIRY_TIME = "30m";
        OG_CACHE_CONSIDER_HOST = "true";
        SERVE_ROBOTS_TXT = "false";
      };
      extraOptions = ["--ip=${ips.anubis-site}"] ++ addHosts ++ networkOpts;
    };

    tls-init = {
      image = "alpine:3.21";
      environmentFiles = [envFile];
      cmd = [
        "/bin/sh"
        "-c"
        "apk add --no-cache openssl >/dev/null && /bin/sh /scripts/init-self-signed.sh"
      ];
      volumes = [
        "${root}/edge/scripts:/scripts:ro"
        "letsencrypt:/etc/letsencrypt"
      ];
      extraOptions = ["--network=host"];
    };

    postgres = {
      image = "postgres:16-alpine";
      environmentFiles = [envFile];
      volumes = ["postgres_data:/var/lib/postgresql/data"];
      extraOptions = ["--ip=${ips.postgres}"] ++ addHosts ++ networkOpts;
    };

    valkey = {
      image = "valkey/valkey:8.1.4-alpine";
      environmentFiles = [envFile];
      volumes = ["valkey_data:/data"];
      extraOptions = ["--ip=${ips.valkey}"] ++ addHosts ++ networkOpts;
    };

    minio = {
      image = "docker.io/elestio/minio@sha256:25348a257f1ece1b192f25f6cd9854618fa86422ac87b494b5d4e629c556d4bd";
      environmentFiles = [envFile];
      cmd = ["server" "/data" "--console-address" ":9001"];
      volumes = [
        "minio_data:/data"
        "/etc/combox-minio-kms:/run/secrets/kms_master_key:ro"
      ];
      extraOptions = ["--ip=${ips.minio}"] ++ addHosts ++ networkOpts;
    };

    coturn = {
      image = "coturn/coturn:4.6.3-alpine";
      # Host networking is required: the relay must be reachable on the public
      # IP, and coturn advertises its own addresses in the TURN allocations.
      # external-ip is (public/private); update it if either changes.
      cmd = [
        "--use-auth-secret"
        "--static-auth-secret=${shortSecret "calls-turn"}"
        "--realm=neome.uk"
        "--listening-port=3478"
        "--min-port=40000"
        "--max-port=40099"
        "--external-ip=91.107.255.167/192.168.1.124"
        "--fingerprint"
        "--stale-nonce=600"
        "--no-cli"
        "--no-tls"
        "--no-dtls"
        "--no-multicast-peers"
        "--verbose"
      ];
      extraOptions = ["--network=host"];
    };

    pgweb = {
      image = "sosedoff/pgweb:latest";
      environmentFiles = [envFile];
      cmd = [
        "/usr/bin/pgweb"
        "--bind=0.0.0.0"
        "--listen=8081"
        "--prefix=tools/db"
        "--url=postgres://chat:${shortSecret "postgres-password"}@${ips.postgres}:5432/chat?sslmode=disable"
      ];
      dependsOn = ["postgres"];
      extraOptions = ["--ip=${ips.pgweb}"] ++ addHosts ++ networkOpts;
    };
  };
}
