{ config, pkgs, lib, ... }:

let
  root = "/home/d7tun6/files/mounts/TS480SSD/services/prod/ComBox";
  envFile = "/etc/combox.env";
  netName = "combox";
  netSubnet = "10.90.0.0/24";
  netGateway = "10.90.0.1";

  secret = name: builtins.hashString "sha256" "combox-${name}";
  shortSecret = name: builtins.substring 0 32 (secret name);

  envVars = {
    EDGE_BIND_IP = "0.0.0.0";
    EDGE_HTTP_PORT = "80";
    EDGE_HTTPS_PORT = "443";
    EDGE_TOOLS_HTTPS_PORT = "9443";
    EDGE_TLS_DOMAIN = "localhost";
    EDGE_SITE_DOMAIN = "localhost";
    EDGE_APP_DOMAIN = "app.localhost";
    EDGE_API_DOMAIN = "api.localhost";
    EDGE_STATUS_DOMAIN = "status.localhost";
    EDGE_DEFAULT_LOCALE = "en";
    EDGE_CLIENT_MAX_BODY_SIZE = "25m";
    EDGE_WS_READ_TIMEOUT = "3600s";
    EDGE_UPSTREAM_TLS_VERIFY = "off";
    EDGE_UPSTREAM_TLS_VERIFY_DEPTH = "2";
    EDGE_UPSTREAM_TLS_TRUSTED_CA = "/etc/nginx/mtls/ca.crt";
    EDGE_UPSTREAM_TLS_CLIENT_CERT = "/etc/nginx/mtls/edge.crt";
    EDGE_UPSTREAM_TLS_CLIENT_KEY = "/etc/nginx/mtls/edge.key";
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

    BACKEND_UPSTREAM = "combox-backend:8080";
    APP_UPSTREAM = "combox-app-vue:4173";
    SITE_UPSTREAM = "host.containers.internal:3001";
    BACKEND_SERVERS = "server combox-backend:8080 resolve;";
    APP_SERVERS = "server combox-app-vue:4173 resolve;";
    SITE_SERVERS = "server host.containers.internal:3001 resolve;";
    ADMIN_UI = "pgweb";
    LOGS_UI_UPSTREAM = "status:8080";

    POSTGRES_DB = "chat";
    POSTGRES_USER = "chat";
    POSTGRES_PASSWORD = shortSecret "postgres-password";
    POSTGRES_DSN = "postgres://chat:${shortSecret "postgres-password"}@postgres:5432/chat?sslmode=disable";

    VALKEY_PASSWORD = "";
    VALKEY_DB = "0";
    VALKEY_ADDR = "valkey:6379";

    MINIO_ROOT_USER = "minioadmin";
    MINIO_ROOT_PASSWORD = shortSecret "minio-password";
    MINIO_BUCKET = "chat-media";
    MINIO_PUBLIC_BASE_URL = "";
    MINIO_SECURE = "false";
    MINIO_REGION = "us-east-1";
    MINIO_SSE_MODE = "s3";
    MINIO_API_INTERNAL = "minio:9000";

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
    AUTH_EMAIL_VERIFY_ENABLED = "false";
    AUTH_EMAIL_CODE_TTL = "10m";
    AUTH_EMAIL_CODE_MAX_ATTEMPTS = "5";
    RESEND_API_KEY = "";
    RESEND_FROM = "Combox <noreply@your-domain.example>";
    RESEND_BASE_URL = "https://api.resend.com";
    GIPHY_API_KEY = "";
    BOT_TOKEN_PEPPER = shortSecret "bot-token-pepper";
    AUTH_ACCESS_TTL = "15m";
    AUTH_REFRESH_TTL = "720h";
    MIGRATIONS_ENABLED = "true";
    MIGRATIONS_PATH = "/app/migrations";
    STRINGS_PATH = "/app/strings";

    NODE_ENV = "production";
    HOST = "0.0.0.0";
    PORT = "4173";
    PUBLIC_API_BASE_URL = "https://api.localhost/api/private/v1";
    PUBLIC_WS_BASE_URL = "wss://api.localhost/api/private/v1/ws";
  };

  envFileContent = lib.concatStringsSep "\n" (
    lib.mapAttrsToList (name: value: "${name}=${value}") envVars
  );

  hostAccess = [ "--add-host=host.containers.internal:host-gateway" ];
  networkOpts = [ "--network=${netName}" ];
in
{
  virtualisation.podman = {
    enable = true;
    autoPrune.enable = true;
    dockerCompat = true;
    defaultNetwork.settings.dns_enabled = true;
  };
  virtualisation.oci-containers.backend = "podman";

  environment.etc."combox.env".text = envFileContent;

  networking.firewall = {
    allowedTCPPorts = [ 80 443 9443 ];
    allowedUDPPorts = [ 80 443 9443 ];
    interfaces."podman+".allowedUDPPorts = [ 53 ];
  };

  systemd.services."podman-network-${netName}" = {
    description = "Ensure podman network ${netName} exists";
    after = [ "network-online.target" ];
    wants = [ "network-online.target" ];
    wantedBy = [ "multi-user.target" ];

    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = "${pkgs.runtimeShell} -c '${pkgs.podman}/bin/podman network exists ${netName} || ${pkgs.podman}/bin/podman network create ${netName} --subnet ${netSubnet} --gateway ${netGateway}'";
    };
  };

  systemd.services.combox-pull-images = {
    description = "Pull all ComBox container images";
    after = [ "podman-network-${netName}.service" ];
    wants = [ "podman-network-${netName}.service" ];
    wantedBy = [ "multi-user.target" ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
    preStart = lib.concatStringsSep "\n" (map (img:
      "${pkgs.podman}/bin/podman pull ${img}"
    ) [
      "python:3.12-alpine"
      "nginx:1.27-alpine"
      "ghcr.io/techarohq/anubis:latest"
      "alpine:3.21"
      "foxixus/combox-backend:latest"
      "foxixus/combox-app-vue:latest"
      "postgres:16-alpine"
      "valkey/valkey:8.1.4-alpine"
      "docker.io/elestio/minio@sha256:25348a257f1ece1b192f25f6cd9854618fa86422ac87b494b5d4e629c556d4bd"
      "sosedoff/pgweb:latest"
    ]);
  };

  virtualisation.oci-containers.containers = {
    strings-validate = {
      image = "python:3.12-alpine";
      cmd = [ "python" "edge/scripts/validate_strings.py" ];
      workdir = "/workspace";
      volumes = [ "${root}:/workspace:ro" ];
      autoStart = false;
      extraOptions = networkOpts;
    };

    nginx = {
      image = "nginx:1.27-alpine";
      dependsOn = [
        "anubis-app"
        "anubis-site"
        "tls-init"
        "postgres"
        "valkey"
        "minio"
        "combox-backend"
        "combox-app-vue"
      ];
      ports = [ "80:80" "443:443" "9443:9443" ];
      environmentFiles = [ envFile ];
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
        "nginx_logs:/var/log/nginx"
      ];
      extraOptions = hostAccess ++ networkOpts;
    };

    anubis-app = {
      image = "ghcr.io/techarohq/anubis:latest";
      environmentFiles = [ envFile ];
      environment = {
        BIND = ":8923";
        TARGET = "http://nginx:8088";
        COOKIE_DOMAIN = "app.localhost";
        REDIRECT_DOMAINS = "app.localhost";
        DIFFICULTY = "6";
        OG_PASSTHROUGH = "true";
        OG_EXPIRY_TIME = "30m";
        OG_CACHE_CONSIDER_HOST = "true";
        SERVE_ROBOTS_TXT = "false";
      };
      extraOptions = networkOpts;
    };

    anubis-site = {
      image = "ghcr.io/techarohq/anubis:latest";
      environmentFiles = [ envFile ];
      environment = {
        BIND = ":8923";
        TARGET = "http://nginx:8089";
        COOKIE_DOMAIN = "localhost";
        REDIRECT_DOMAINS = "localhost";
        DIFFICULTY = "8";
        OG_PASSTHROUGH = "true";
        OG_EXPIRY_TIME = "30m";
        OG_CACHE_CONSIDER_HOST = "true";
        SERVE_ROBOTS_TXT = "false";
      };
      extraOptions = networkOpts;
    };

    tls-init = {
      image = "alpine:3.21";
      environmentFiles = [ envFile ];
      cmd = [
        "/bin/sh" "-c"
        "apk add --no-cache openssl >/dev/null && /bin/sh /scripts/init-self-signed.sh"
      ];
      volumes = [
        "${root}/edge/scripts:/scripts:ro"
        "letsencrypt:/etc/letsencrypt"
      ];
      extraOptions = [ "--network=host" ];
    };

    combox-backend = {
      image = "foxixus/combox-backend:latest";
      environmentFiles = [ envFile ];
      dependsOn = [ "postgres" "valkey" "minio" ];
      extraOptions = networkOpts;
    };

    combox-app-vue = {
      image = "foxixus/combox-app-vue:latest";
      environmentFiles = [ envFile ];
      extraOptions = networkOpts;
    };

    postgres = {
      image = "postgres:16-alpine";
      environmentFiles = [ envFile ];
      volumes = [ "postgres_data:/var/lib/postgresql/data" ];
      extraOptions = networkOpts;
    };

    valkey = {
      image = "valkey/valkey:8.1.4-alpine";
      volumes = [ "valkey_data:/data" ];
      extraOptions = networkOpts;
    };

    minio = {
      image = "docker.io/elestio/minio@sha256:25348a257f1ece1b192f25f6cd9854618fa86422ac87b494b5d4e629c556d4bd";
      environmentFiles = [ envFile ];
      cmd = [ "server" "/data" "--console-address" ":9001" ];
      volumes = [ "minio_data:/data" ];
      extraOptions = networkOpts;
    };

    pgweb = {
      image = "sosedoff/pgweb:latest";
      environmentFiles = [ envFile ];
      cmd = [
        "/usr/bin/pgweb"
        "--bind=0.0.0.0"
        "--listen=8081"
        "--prefix=tools/db"
        "--host=postgres"
        "--port=5432"
      ];
      dependsOn = [ "postgres" ];
      extraOptions = networkOpts;
    };
  };
}
