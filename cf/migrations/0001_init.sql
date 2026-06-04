-- frp-panel Master → Cloudflare D1 (SQLite) schema.
--
-- Translated 1:1 from the Go GORM models (models/*.go) + DAO query patterns
-- (services/dao/*.go). See docs/cf/01-architecture-and-migration-plan.md §5.
--
-- Conventions:
--   * string                 -> TEXT
--   * int / int64 / uint*    -> INTEGER
--   * bool                   -> INTEGER (0/1)
--   * time.Time/DeletedAt    -> TEXT (RFC3339)  [GORM/SQLite datetime affinity]
--   * []byte                 -> BLOB
--   * GORM JSON[T]/GormArray -> TEXT (json-encoded in app code)
--   * soft delete: keep deleted_at; mutations hard-delete (Go uses .Unscoped());
--     reads append "AND deleted_at IS NULL" (centralized in src/db/scope.ts).
--   * multi-tenancy: NO DB-level isolation; every business query filters
--     user_id + tenant_id in app code.
--   * casbin_rule is intentionally DROPPED (casbin is initialized but never
--     enforced in the Go request path).
--
-- GORM column-name quirks preserved exactly so any retained raw SQL keeps working:
--   WireGuardID->wire_guard_id, FromWireGuardID->from_wire_guard_id,
--   WsListenPort->ws_listen_port, ConfigContent->config_content,
--   OriginClientID->origin_client_id.
--
-- VERIFY-BEFORE-LOCK (see open questions in the migration plan):
--   * exact column names of the two GORM join tables (user_group_memberships,
--     worker_clients) — dump from a live `sqlite3 data.db .schema`.
--   * exact column order inside composite UNIQUE indexes (endpoints especially).
--   * foreign keys are declared as comments only — the Go app does not depend on
--     DB-level FK enforcement (it does cascades in code via Association().Clear()).

PRAGMA foreign_keys = OFF;

-- ───────────────────────────── users ─────────────────────────────
-- user_id is an APP-ASSIGNED integer PK (NOT autoincrement). user 1 = admin
-- (defs.DefaultAdminUserID). status: 0=UNKNOWN 1=NORMAL 2=BANED. role: string enum.
CREATE TABLE IF NOT EXISTS users (
  user_id    INTEGER PRIMARY KEY,
  user_name  TEXT    NOT NULL,
  password   TEXT,
  email      TEXT    NOT NULL,
  status     INTEGER,
  role       TEXT,
  tenant_id  INTEGER,
  token      TEXT,
  created_at TEXT,
  updated_at TEXT,
  deleted_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_user_name ON users (user_name);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email     ON users (email);
CREATE INDEX        IF NOT EXISTS idx_users_deleted_at ON users (deleted_at);

-- ──────────────────────────── user_groups ────────────────────────
CREATE TABLE IF NOT EXISTS user_groups (
  group_id   TEXT PRIMARY KEY,
  group_name TEXT    NOT NULL,
  tenant_id  INTEGER NOT NULL,
  comment    TEXT,
  created_at TEXT,
  updated_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_group_tenant_name ON user_groups (group_name, tenant_id);

-- ────────────────────── user_group_memberships ───────────────────
-- Implicit GORM many2many join (users <-> user_groups). Column names are
-- GORM-derived; verify against a live .schema dump.
CREATE TABLE IF NOT EXISTS user_group_memberships (
  user_id             INTEGER NOT NULL,
  user_group_group_id TEXT    NOT NULL,
  PRIMARY KEY (user_id, user_group_group_id)
);

-- ───────────────────────────── clients ───────────────────────────
-- client_id is the natural string PK referenced (without DB FKs) by servers,
-- proxy_config, endpoints, wireguards, worker_clients.
CREATE TABLE IF NOT EXISTS clients (
  client_id        TEXT PRIMARY KEY,
  server_id        TEXT,
  tenant_id        INTEGER NOT NULL,
  user_id          INTEGER NOT NULL,
  config_content   BLOB,                 -- JSON frp ClientConfig as bytes
  connect_secret   TEXT    NOT NULL,
  stopped          INTEGER,
  comment          TEXT,
  is_shadow        INTEGER,
  origin_client_id TEXT,
  frps_url         TEXT,
  ephemeral        INTEGER,
  last_seen_at     TEXT,
  created_at       TEXT,
  updated_at       TEXT,
  deleted_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_clients_is_shadow        ON clients (is_shadow);
CREATE INDEX IF NOT EXISTS idx_clients_origin_client_id ON clients (origin_client_id);
CREATE INDEX IF NOT EXISTS idx_clients_frps_url         ON clients (frps_url);
CREATE INDEX IF NOT EXISTS idx_clients_ephemeral        ON clients (ephemeral);
CREATE INDEX IF NOT EXISTS idx_clients_last_seen_at     ON clients (last_seen_at);
CREATE INDEX IF NOT EXISTS idx_clients_deleted_at       ON clients (deleted_at);
-- normalClientFilter (dao/client.go) relies on SQLite LENGTH()/NULL semantics +
-- the ephemeral/last_seen_at window — implemented in src/db/clients.ts.

-- ───────────────────────────── servers ───────────────────────────
-- NOTE: in the Go model server_id carries json tag "client_id" (a quirk); the
-- column is server_id. frps_urls is a JSON []string. tenant_id had a malformed
-- gorm tag — we add a plain index conservatively.
CREATE TABLE IF NOT EXISTS servers (
  server_id      TEXT PRIMARY KEY,
  tenant_id      INTEGER NOT NULL,
  user_id        INTEGER NOT NULL,
  server_ip      TEXT,
  config_content BLOB,                   -- JSON frp ServerConfig as bytes
  connect_secret TEXT    NOT NULL,
  comment        TEXT,
  frps_urls      TEXT,                   -- JSON []string
  created_at     TEXT,
  updated_at     TEXT,
  deleted_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_servers_tenant_id  ON servers (tenant_id);
CREATE INDEX IF NOT EXISTS idx_servers_deleted_at ON servers (deleted_at);

-- ──────────────────────────── proxy_config ───────────────────────
-- Singular table name "proxy_config" (matches GORM). gorm.Model PK.
CREATE TABLE IF NOT EXISTS proxy_config (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at       TEXT,
  updated_at       TEXT,
  deleted_at       TEXT,
  server_id        TEXT,
  client_id        TEXT,
  name             TEXT,
  type             TEXT,
  user_id          INTEGER,
  tenant_id        INTEGER,
  origin_client_id TEXT,
  content          BLOB,                 -- JSON TypedProxyConfig as bytes
  stopped          INTEGER,
  worker_id        TEXT                  -- references workers.id (no DB FK)
);
CREATE INDEX IF NOT EXISTS idx_proxy_config_deleted_at       ON proxy_config (deleted_at);
CREATE INDEX IF NOT EXISTS idx_proxy_config_server_id        ON proxy_config (server_id);
CREATE INDEX IF NOT EXISTS idx_proxy_config_client_id        ON proxy_config (client_id);
CREATE INDEX IF NOT EXISTS idx_proxy_config_name             ON proxy_config (name);
CREATE INDEX IF NOT EXISTS idx_proxy_config_type             ON proxy_config (type);
CREATE INDEX IF NOT EXISTS idx_proxy_config_user_id          ON proxy_config (user_id);
CREATE INDEX IF NOT EXISTS idx_proxy_config_tenant_id        ON proxy_config (tenant_id);
CREATE INDEX IF NOT EXISTS idx_proxy_config_origin_client_id ON proxy_config (origin_client_id);
CREATE INDEX IF NOT EXISTS idx_proxy_config_stopped          ON proxy_config (stopped);
CREATE INDEX IF NOT EXISTS idx_proxy_config_worker_id        ON proxy_config (worker_id);

-- ──────────────────────────── proxy_stats ────────────────────────
-- PK is proxy_id (legacy gorm tag). user_id=0 rows are shared/server-level.
-- NOTE: dao AdminGetAllProxyStats used SELECT ... FOR UPDATE — drop locking on D1.
CREATE TABLE IF NOT EXISTS proxy_stats (
  proxy_id            INTEGER PRIMARY KEY AUTOINCREMENT,
  server_id           TEXT,
  client_id           TEXT,
  origin_client_id    TEXT,
  name                TEXT,
  type                TEXT,
  user_id             INTEGER,
  tenant_id           INTEGER,
  today_traffic_in    INTEGER,
  today_traffic_out   INTEGER,
  history_traffic_in  INTEGER,
  history_traffic_out INTEGER,
  created_at          TEXT,
  updated_at          TEXT,
  deleted_at          TEXT
);
CREATE INDEX IF NOT EXISTS idx_proxy_stats_server_id        ON proxy_stats (server_id);
CREATE INDEX IF NOT EXISTS idx_proxy_stats_client_id        ON proxy_stats (client_id);
CREATE INDEX IF NOT EXISTS idx_proxy_stats_origin_client_id ON proxy_stats (origin_client_id);
CREATE INDEX IF NOT EXISTS idx_proxy_stats_user_id          ON proxy_stats (user_id);
CREATE INDEX IF NOT EXISTS idx_proxy_stats_tenant_id        ON proxy_stats (tenant_id);
CREATE INDEX IF NOT EXISTS idx_proxy_stats_deleted_at       ON proxy_stats (deleted_at);

-- ─────────────────────────── history_proxy_stats ─────────────────
-- Append-only daily snapshot (CollectDailyStats cron). gorm.Model PK.
CREATE TABLE IF NOT EXISTS history_proxy_stats (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at       TEXT,
  updated_at       TEXT,
  deleted_at       TEXT,
  proxy_id         INTEGER,
  server_id        TEXT,
  client_id        TEXT,
  origin_client_id TEXT,
  name             TEXT,
  type             TEXT,
  user_id          INTEGER,
  tenant_id        INTEGER,
  traffic_in       INTEGER,
  traffic_out      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_history_proxy_stats_deleted_at       ON history_proxy_stats (deleted_at);
CREATE INDEX IF NOT EXISTS idx_history_proxy_stats_proxy_id         ON history_proxy_stats (proxy_id);
CREATE INDEX IF NOT EXISTS idx_history_proxy_stats_server_id        ON history_proxy_stats (server_id);
CREATE INDEX IF NOT EXISTS idx_history_proxy_stats_client_id        ON history_proxy_stats (client_id);
CREATE INDEX IF NOT EXISTS idx_history_proxy_stats_origin_client_id ON history_proxy_stats (origin_client_id);
CREATE INDEX IF NOT EXISTS idx_history_proxy_stats_user_id          ON history_proxy_stats (user_id);
CREATE INDEX IF NOT EXISTS idx_history_proxy_stats_tenant_id        ON history_proxy_stats (tenant_id);

-- ───────────────────────────── workers ───────────────────────────
-- id is a string PK. user_id/tenant_id are uint32 in Go (INTEGER here).
-- socket is a JSON pb.Socket. code can be large.
CREATE TABLE IF NOT EXISTS workers (
  id              TEXT PRIMARY KEY,
  name            TEXT,
  user_id         INTEGER,
  tenant_id       INTEGER,
  socket          TEXT,                  -- JSON pb.Socket
  code_entry      TEXT,
  code            TEXT,
  config_template TEXT,
  created_at      TEXT,
  updated_at      TEXT,
  deleted_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_workers_name       ON workers (name);
CREATE INDEX IF NOT EXISTS idx_workers_user_id    ON workers (user_id);
CREATE INDEX IF NOT EXISTS idx_workers_tenant_id  ON workers (tenant_id);
CREATE INDEX IF NOT EXISTS idx_workers_deleted_at ON workers (deleted_at);

-- ──────────────────────────── worker_clients ─────────────────────
-- Implicit GORM many2many join (workers <-> clients), CASCADE in Go.
-- Column names GORM-derived; verify against a live .schema dump.
CREATE TABLE IF NOT EXISTS worker_clients (
  worker_id        TEXT NOT NULL,
  client_client_id TEXT NOT NULL,
  PRIMARY KEY (worker_id, client_client_id)
);

-- ───────────────────────────── certs ─────────────────────────────
-- Single logical row name='default' holds the master TLS keypair (RSA-4096 PEM).
-- If transport mTLS is retired on the DO path (recommended), this table is unused;
-- kept for parity / GetClientCert compatibility.
CREATE TABLE IF NOT EXISTS certs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT,
  updated_at TEXT,
  deleted_at TEXT,
  name       TEXT,
  cert_file  BLOB,
  key_file   BLOB,
  ca_file    BLOB
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_certs_name       ON certs (name);
CREATE INDEX        IF NOT EXISTS idx_certs_deleted_at ON certs (deleted_at);

-- ──────────────────────────── wireguards ─────────────────────────
-- dns_servers/tags are JSON []string (declared varchar in Go; use TEXT here).
-- Three composite UNIQUE indexes all keyed on client_id.
CREATE TABLE IF NOT EXISTS wireguards (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at     TEXT,
  updated_at     TEXT,
  deleted_at     TEXT,
  name           TEXT,
  user_id        INTEGER,
  tenant_id      INTEGER,
  private_key    TEXT,
  local_address  TEXT,
  listen_port    INTEGER,
  interface_mtu  INTEGER,
  dns_servers    TEXT,                   -- JSON []string
  client_id      TEXT,
  network_id     INTEGER,
  tags           TEXT,                   -- JSON []string
  ws_listen_port INTEGER,
  use_gvisor_net INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_client_id_name           ON wireguards (client_id, name);
CREATE UNIQUE INDEX IF NOT EXISTS idx_client_id_listen_port    ON wireguards (client_id, listen_port);
CREATE UNIQUE INDEX IF NOT EXISTS idx_client_id_ws_listen_port ON wireguards (client_id, ws_listen_port);
CREATE INDEX        IF NOT EXISTS idx_wireguards_user_id       ON wireguards (user_id);
CREATE INDEX        IF NOT EXISTS idx_wireguards_tenant_id     ON wireguards (tenant_id);
CREATE INDEX        IF NOT EXISTS idx_wireguards_network_id    ON wireguards (network_id);
CREATE INDEX        IF NOT EXISTS idx_wireguards_deleted_at    ON wireguards (deleted_at);

-- ───────────────────────────── networks ──────────────────────────
CREATE TABLE IF NOT EXISTS networks (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT,
  updated_at TEXT,
  deleted_at TEXT,
  name       TEXT,
  user_id    INTEGER,
  tenant_id  INTEGER,
  cidr       TEXT,
  acl        TEXT                        -- JSON pb.AclConfig
);
CREATE INDEX IF NOT EXISTS idx_networks_name       ON networks (name);
CREATE INDEX IF NOT EXISTS idx_networks_user_id    ON networks (user_id);
CREATE INDEX IF NOT EXISTS idx_networks_tenant_id  ON networks (tenant_id);
CREATE INDEX IF NOT EXISTS idx_networks_cidr       ON networks (cidr);
CREATE INDEX IF NOT EXISTS idx_networks_deleted_at ON networks (deleted_at);

-- ───────────────────────────── endpoints ─────────────────────────
-- Composite UNIQUE (client_id,host,port,type) named idx_client_id_host_port_type.
-- The legacy 3-col idx_client_id_host_port is intentionally NOT created
-- (models/db.go DropIndex). Column order in the unique index: GORM uses struct
-- field declaration order (host,port,type,client_id) — verify on a live dump;
-- the UNIQUE tuple is identical either way.
CREATE TABLE IF NOT EXISTS endpoints (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at    TEXT,
  updated_at    TEXT,
  deleted_at    TEXT,
  host          TEXT,
  port          INTEGER,
  uri           TEXT,
  type          TEXT,
  wire_guard_id INTEGER,                 -- WireGuardID -> wire_guard_id
  client_id     TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_client_id_host_port_type ON endpoints (host, port, type, client_id);
CREATE INDEX        IF NOT EXISTS idx_endpoints_type           ON endpoints (type);
CREATE INDEX        IF NOT EXISTS idx_endpoints_wire_guard_id  ON endpoints (wire_guard_id);
CREATE INDEX        IF NOT EXISTS idx_endpoints_deleted_at     ON endpoints (deleted_at);

-- ─────────────────────────── wireguard_links ─────────────────────
-- Directed edge From->To. Column naming: from_wire_guard_id / to_wire_guard_id.
CREATE TABLE IF NOT EXISTS wireguard_links (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at          TEXT,
  updated_at          TEXT,
  deleted_at          TEXT,
  user_id             INTEGER,
  tenant_id           INTEGER,
  network_id          INTEGER,
  from_wire_guard_id  INTEGER,
  to_wire_guard_id    INTEGER,
  to_endpoint_id      INTEGER,
  up_bandwidth_mbps   INTEGER,
  down_bandwidth_mbps INTEGER,
  latency_ms          INTEGER,
  active              INTEGER
);
CREATE INDEX IF NOT EXISTS idx_wireguard_links_user_id            ON wireguard_links (user_id);
CREATE INDEX IF NOT EXISTS idx_wireguard_links_tenant_id          ON wireguard_links (tenant_id);
CREATE INDEX IF NOT EXISTS idx_wireguard_links_network_id         ON wireguard_links (network_id);
CREATE INDEX IF NOT EXISTS idx_wireguard_links_from_wire_guard_id ON wireguard_links (from_wire_guard_id);
CREATE INDEX IF NOT EXISTS idx_wireguard_links_to_wire_guard_id   ON wireguard_links (to_wire_guard_id);
CREATE INDEX IF NOT EXISTS idx_wireguard_links_to_endpoint_id     ON wireguard_links (to_endpoint_id);
CREATE INDEX IF NOT EXISTS idx_wireguard_links_active             ON wireguard_links (active);

-- ───────────────────────── foreign keys (advisory) ───────────────
-- The Go app does cascades in code, not via DB FKs. If you want D1 to enforce
-- them, recreate the tables with these REFERENCES + `PRAGMA foreign_keys=ON`:
--   wireguards.network_id      -> networks.id        ON DELETE CASCADE
--   endpoints.wire_guard_id    -> wireguards.id      ON DELETE CASCADE
--   wireguard_links.from/to_wire_guard_id -> wireguards.id ON DELETE CASCADE
--   wireguard_links.to_endpoint_id -> endpoints.id   ON DELETE CASCADE
--   worker_clients.* CASCADE
-- Left off by default to mirror the current (unenforced) behavior.
