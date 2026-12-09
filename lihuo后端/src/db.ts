import { DatabaseSync } from "node:sqlite";
import { dirname } from "node:path";
import { mkdirSync } from "node:fs";

import { env } from "./env.ts";

/**
 * 数据层：Node 内置 SQLite（零原生依赖，容器里不需要编译）。
 * - 金额一律整数「分」，时间一律 unix 秒
 * - 单写锁，适合单实例；上多实例时按 BACKEND_PLAN 的 D5 换 Postgres
 *
 * Phase 5.1D 之后本文件只剩三类职责：
 * 1. 建表与补列（`migrate()`，启动期同步执行）；
 * 2. 提供唯一同步连接入口 `rawDb()`，仅供初始化与 SQLite 异步适配器使用；
 * 3. 纯工具函数 `now()` / `parseJson()`。
 *
 * 业务模块一律通过 `src/dal/` 的异步接口访问数据库；
 * 旧同步兼容层（getOne/getAll/run/tx/db）已删除，`rawDb()` 不得出现在业务路径。
 */

let instance: DatabaseSync | null = null;

export function now(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * 原始同步连接：唯一合法用途是
 * - `src/dal/sqlite.ts` 的异步适配器（连接调度由它负责）；
 * - `migrate()` / `useMemoryDb()` 等初始化与测试辅助。
 *
 * 业务模块（src/modules/**、src/core/**）禁止直接调用；违反会被
 * `scripts/dal-cleanup-test.mjs` 的静态扫描拦下。
 */
export function rawDb(): DatabaseSync {
  if (instance) return instance;
  mkdirSync(dirname(env.dbPath), { recursive: true });
  const conn = new DatabaseSync(env.dbPath);
  conn.exec("PRAGMA journal_mode = WAL;");
  conn.exec("PRAGMA foreign_keys = ON;");
  conn.exec("PRAGMA busy_timeout = 5000;");
  migrate(conn);
  instance = conn;
  return conn;
}

/** 建表 + 轻量补列。只在 rawDb()/useMemoryDb() 内部调用。 */
function migrate(conn: DatabaseSync): void {
  conn.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      username          TEXT NOT NULL UNIQUE,
      password_hash     TEXT NOT NULL,
      role              TEXT NOT NULL DEFAULT 'user',
      status            TEXT NOT NULL DEFAULT 'active',
      quota_cents       INTEGER NOT NULL DEFAULT 0,
      points            INTEGER NOT NULL DEFAULT 0,
      email             TEXT,
      email_verified_at INTEGER,
      display_name      TEXT,
      avatar_media_key  TEXT,
      last_login_at     INTEGER,
      deleted_at        INTEGER,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email
      ON users(email) WHERE email IS NOT NULL;

CREATE TABLE IF NOT EXISTS admin_grants (
  token_hash TEXT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, scope_hash TEXT NOT NULL, expires_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_factors (
  user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL UNIQUE, public_key TEXT NOT NULL, counter BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_verified_sessions (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_admin_grants_user ON admin_grants(user_id);
CREATE INDEX IF NOT EXISTS idx_admin_grants_exp ON admin_grants(expires_at);
CREATE TABLE IF NOT EXISTS admin_recoveries (
  id TEXT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  claim_hash TEXT NOT NULL, factor_id TEXT NOT NULL, approval_key TEXT, owner_hash TEXT, approved_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_admin_recoveries_user ON admin_recoveries(user_id);
CREATE TABLE IF NOT EXISTS admin_owner_counters (
  credential_id TEXT PRIMARY KEY, counter BIGINT NOT NULL
);
    CREATE TABLE IF NOT EXISTS sessions (
      id           TEXT PRIMARY KEY,
      user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash   TEXT NOT NULL UNIQUE,
      created_at   INTEGER NOT NULL,
      expires_at   INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      ip           TEXT,
      user_agent   TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions(expires_at);
CREATE TABLE IF NOT EXISTS agent_devices (
  id TEXT PRIMARY KEY,
  public_key TEXT NOT NULL UNIQUE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  revoked_at BIGINT
);
CREATE TABLE IF NOT EXISTS agent_device_challenges (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  nonce TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_device_bindings (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES agent_devices(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  secret_hash TEXT NOT NULL UNIQUE,
  UNIQUE(device_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_agent_device_sessions ON agent_device_bindings(session_id);
CREATE TABLE IF NOT EXISTS agent_read_grants (
  token_hash TEXT PRIMARY KEY,
  binding_id TEXT NOT NULL REFERENCES agent_device_bindings(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  resource TEXT NOT NULL,
  origin TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_read_exp ON agent_read_grants(expires_at);


    CREATE TABLE IF NOT EXISTS login_attempts (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      username   TEXT NOT NULL,
      ip         TEXT,
      ok         INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_attempts ON login_attempts(username, created_at);

    /* 邮箱验证：与找回密码分开，有效期更长（24h） */
    CREATE TABLE IF NOT EXISTS email_verifications (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      email      TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL,
      used_at    INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_email_verifications ON email_verifications(user_id, created_at);

    /* 找回密码：只存令牌哈希，一次性、有有效期 */
    CREATE TABLE IF NOT EXISTS password_resets (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL,
      used_at    INTEGER,
      ip         TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_resets_user ON password_resets(user_id, created_at);

    CREATE TABLE IF NOT EXISTS audit_logs (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER,
      username   TEXT,
      action     TEXT NOT NULL,
      target     TEXT,
      detail     TEXT,
      ip         TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_logs(created_at);

    /* 额度流水：钱从哪来。与 usage_records（钱怎么花）互补 */
    CREATE TABLE IF NOT EXISTS credit_transactions (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id       INTEGER NOT NULL REFERENCES users(id),
      kind          TEXT NOT NULL,
      amount_cents  INTEGER NOT NULL,
      balance_after INTEGER NOT NULL,
      operator_id   INTEGER,
      reason        TEXT NOT NULL,
      ref_id        TEXT,
      created_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_credit_user ON credit_transactions(user_id, id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_ref
      ON credit_transactions(ref_id) WHERE ref_id IS NOT NULL;

    /* 充值套餐：可同时发放虚拟积分与生成额度（分） */
    CREATE TABLE IF NOT EXISTS point_packages (
      id           TEXT PRIMARY KEY,
      name         TEXT NOT NULL,
      subtitle     TEXT NOT NULL DEFAULT '',
      price_cents  INTEGER NOT NULL,
      points       INTEGER NOT NULL,
      bonus_points INTEGER NOT NULL DEFAULT 0,
      credit_cents INTEGER NOT NULL DEFAULT 0,
      badge        TEXT,
      highlights   TEXT NOT NULL DEFAULT '[]',
      recommended  INTEGER NOT NULL DEFAULT 0,
      enabled      INTEGER NOT NULL DEFAULT 1,
      sort_order   INTEGER NOT NULL DEFAULT 0,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL
    );

    /* 充值订单：下单快照价格、积分与生成额度，支付成功后按 refId 幂等入账 */
    CREATE TABLE IF NOT EXISTS point_orders (
      id             TEXT PRIMARY KEY,
      user_id        INTEGER NOT NULL REFERENCES users(id),
      package_id     TEXT NOT NULL,
      package_name   TEXT NOT NULL,
      price_cents    INTEGER NOT NULL,
      points         INTEGER NOT NULL,
      credit_cents   INTEGER NOT NULL DEFAULT 0,
      currency       TEXT NOT NULL DEFAULT 'CNY',
      status         TEXT NOT NULL,
      payment_method TEXT,
      paid_at        INTEGER,
      confirmed_by   INTEGER,
      transaction_id INTEGER,
      credit_transaction_id INTEGER,
      remark         TEXT,
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_orders_user ON point_orders(user_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_orders_status ON point_orders(status, created_at DESC);

    /* 会员套餐：价格、时长、档位与权益配额（-1 表示不限） */
    CREATE TABLE IF NOT EXISTS membership_plans (
      id           TEXT PRIMARY KEY,
      name         TEXT NOT NULL,
      subtitle     TEXT NOT NULL DEFAULT '',
      price_cents  INTEGER NOT NULL,
      days         INTEGER NOT NULL,
      tier         TEXT NOT NULL DEFAULT 'member',
      credit_cents INTEGER NOT NULL DEFAULT 0,
      entitlements TEXT NOT NULL DEFAULT '{}',
      badge        TEXT,
      enabled      INTEGER NOT NULL DEFAULT 1,
      sort_order   INTEGER NOT NULL DEFAULT 0,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL
    );

    /* 会员订单：下单快照价格/时长/权益；状态机 pending → paid → refunded，pending → failed */
    CREATE TABLE IF NOT EXISTS membership_orders (
      id            TEXT PRIMARY KEY,
      user_id       INTEGER NOT NULL REFERENCES users(id),
      plan_id       TEXT NOT NULL,
      plan_name     TEXT NOT NULL,
      price_cents   INTEGER NOT NULL,
      days          INTEGER NOT NULL,
      credit_cents  INTEGER NOT NULL DEFAULT 0,
      tier          TEXT NOT NULL,
      entitlements  TEXT NOT NULL DEFAULT '{}',
      status        TEXT NOT NULL,
      provider      TEXT NOT NULL DEFAULT 'mock',
      provider_order_id TEXT,
      paid_at       INTEGER,
      refunded_at   INTEGER,
      credit_transaction_id INTEGER,
      remark        TEXT,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_morders_user ON membership_orders(user_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_morders_status ON membership_orders(status, created_at DESC);

    /* 会员周期：续费叠加时新周期取代旧周期（旧周期标 superseded） */
    CREATE TABLE IF NOT EXISTS memberships (
      id          TEXT PRIMARY KEY,
      user_id     INTEGER NOT NULL REFERENCES users(id),
      plan_id     TEXT NOT NULL,
      order_id    TEXT NOT NULL,
      tier        TEXT NOT NULL,
      started_at  INTEGER NOT NULL,
      expires_at  INTEGER NOT NULL,
      status      TEXT NOT NULL,
      auto_renew  INTEGER NOT NULL DEFAULT 1,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memberships_user ON memberships(user_id, status, expires_at DESC);

    /* 权益配额：按会员周期发放，used 只增不减 */
    CREATE TABLE IF NOT EXISTS entitlement_grants (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      membership_id   TEXT NOT NULL REFERENCES memberships(id),
      user_id         INTEGER NOT NULL REFERENCES users(id),
      entitlement_key TEXT NOT NULL,
      total           INTEGER NOT NULL,
      used            INTEGER NOT NULL DEFAULT 0,
      period_start    INTEGER NOT NULL,
      period_end      INTEGER NOT NULL,
      created_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_grants_member ON entitlement_grants(membership_id, entitlement_key);

    /* 支付事件：回调幂等键，同一事件重复投递只生效一次 */
    CREATE TABLE IF NOT EXISTS payment_events (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      provider     TEXT NOT NULL,
      event_id     TEXT NOT NULL,
      order_id     TEXT NOT NULL,
      status       TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      created_at   INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_payevents_unique ON payment_events(provider, event_id);

    /* 积分流水：独立于额度（人民币），虚拟点数，仅平台内部发放/扣减 */
    CREATE TABLE IF NOT EXISTS point_transactions (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id       INTEGER NOT NULL REFERENCES users(id),
      kind          TEXT NOT NULL,
      amount        INTEGER NOT NULL,
      balance_after INTEGER NOT NULL,
      operator_id   INTEGER,
      reason        TEXT NOT NULL,
      ref_id        TEXT,
      created_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_points_user ON point_transactions(user_id, id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_points_ref
      ON point_transactions(ref_id) WHERE ref_id IS NOT NULL;

    /* 模型注册表 */
    CREATE TABLE IF NOT EXISTS models (
      model_id             TEXT PRIMARY KEY,
      display_name         TEXT NOT NULL,
      provider             TEXT NOT NULL DEFAULT '',
      description          TEXT NOT NULL DEFAULT '',
      capability           TEXT NOT NULL,
      supported_parameters TEXT NOT NULL DEFAULT '[]',
      default_parameters   TEXT NOT NULL DEFAULT '{}',
      streaming            INTEGER NOT NULL DEFAULT 1,
      context_length       INTEGER,
      max_output_tokens    INTEGER,
      supports_vision      INTEGER NOT NULL DEFAULT 0,
      supports_tools       INTEGER NOT NULL DEFAULT 0,
      supports_video       INTEGER NOT NULL DEFAULT 0,
      channel              TEXT NOT NULL DEFAULT 'api',
      constraints          TEXT NOT NULL DEFAULT '{}',
      capability_detail    TEXT NOT NULL DEFAULT '[]',
      access_tier          TEXT NOT NULL DEFAULT 'free',
      enabled              INTEGER NOT NULL DEFAULT 0,
      created_at           INTEGER NOT NULL,
      updated_at           INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS model_prices (
      model            TEXT PRIMARY KEY,
      in_cents_per_1k  INTEGER NOT NULL DEFAULT 0,
      out_cents_per_1k INTEGER NOT NULL DEFAULT 0,
      enabled          INTEGER NOT NULL DEFAULT 1,
      updated_at       INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS generation_prices (
      model          TEXT PRIMARY KEY,
      cents_per_call INTEGER NOT NULL DEFAULT 0,
      enabled        INTEGER NOT NULL DEFAULT 1,
      updated_at     INTEGER NOT NULL
    );

    /* 消费流水：一次调用一条，既是账单也是幂等凭据 */
    CREATE TABLE IF NOT EXISTS usage_records (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id           INTEGER NOT NULL REFERENCES users(id),
      model             TEXT NOT NULL,
      endpoint          TEXT NOT NULL DEFAULT '',
      status            TEXT NOT NULL,
      reserved_cents    INTEGER NOT NULL DEFAULT 0,
      cost_cents        INTEGER NOT NULL DEFAULT 0,
      prompt_tokens     INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      gateway_quota     INTEGER,
      gateway_request_id TEXT,
      channel_id        TEXT,
      provider_model    TEXT,
      upstream_cost_micros INTEGER NOT NULL DEFAULT 0,
      route_reason      TEXT,
      key_source        TEXT NOT NULL DEFAULT 'platform',
      byok_key_id       TEXT,
      idempotency_key   TEXT,
      error             TEXT,
      /* 人工复核（status='review' 时由回收器写入原因，人工处理后补齐后三列） */
      review_reason     TEXT,
      reviewed_at       INTEGER,
      reviewed_by       INTEGER,
      review_note       TEXT,
      created_at        INTEGER NOT NULL,
      settled_at        INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_usage_user ON usage_records(user_id, id);
    /* 孤儿预扣扫描：WHERE status = 'reserved' AND created_at < ?；对账也按状态聚合 */
    CREATE INDEX IF NOT EXISTS idx_usage_status ON usage_records(status, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_idem
      ON usage_records(user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

    /* 用户项目：payload 是整包画布快照，不含 base64 */
    CREATE TABLE IF NOT EXISTS projects (
      user_id         INTEGER NOT NULL REFERENCES users(id),
      id              TEXT NOT NULL,
      title           TEXT NOT NULL DEFAULT '',
      revision        INTEGER NOT NULL DEFAULT 1,
      schema_version  INTEGER NOT NULL DEFAULT 1,
      payload         TEXT NOT NULL DEFAULT '{}',
      node_count      INTEGER NOT NULL DEFAULT 0,
      connection_count INTEGER NOT NULL DEFAULT 0,
      cover_media_key TEXT,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL,
      deleted_at      INTEGER,
      PRIMARY KEY (user_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_projects_list ON projects(user_id, deleted_at, updated_at);

    /* 项目历史版本：保存时按时间节流留档，恢复前也会先存一份 */
    CREATE TABLE IF NOT EXISTS project_versions (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id          INTEGER NOT NULL REFERENCES users(id),
      project_id       TEXT NOT NULL,
      revision         INTEGER NOT NULL,
      title            TEXT NOT NULL DEFAULT '',
      payload          TEXT NOT NULL DEFAULT '{}',
      node_count       INTEGER NOT NULL DEFAULT 0,
      connection_count INTEGER NOT NULL DEFAULT 0,
      label            TEXT,
      created_at       INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_versions_project ON project_versions(user_id, project_id, id DESC);

    /* 我的素材 */
    CREATE TABLE IF NOT EXISTS assets (
      user_id         INTEGER NOT NULL REFERENCES users(id),
      id              TEXT NOT NULL,
      kind            TEXT NOT NULL,
      title           TEXT NOT NULL DEFAULT '',
      cover_media_key TEXT,
      tags            TEXT NOT NULL DEFAULT '[]',
      source          TEXT,
      note            TEXT,
      metadata        TEXT NOT NULL DEFAULT '{}',
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL,
      PRIMARY KEY (user_id, id)
    );

    /* 媒体对象：数据库只存元数据，本体在对象存储/磁盘 */
    CREATE TABLE IF NOT EXISTS media (
      key          TEXT PRIMARY KEY,
      user_id      INTEGER NOT NULL REFERENCES users(id),
      sha256       TEXT,
      bytes        INTEGER NOT NULL DEFAULT 0,
      mime         TEXT NOT NULL DEFAULT 'application/octet-stream',
      width        INTEGER,
      height       INTEGER,
      duration_ms  INTEGER,
      created_at   INTEGER NOT NULL,
      confirmed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_media_user ON media(user_id, created_at);

    /* 上传意图：签发时落库，commit 只认这里，避免客户端自造 key/大小/类型 */
    CREATE TABLE IF NOT EXISTS media_uploads (
      key            TEXT PRIMARY KEY,
      user_id        INTEGER NOT NULL REFERENCES users(id),
      mime           TEXT NOT NULL,
      declared_bytes INTEGER NOT NULL,
      status         TEXT NOT NULL,
      expires_at     INTEGER NOT NULL,
      created_at     INTEGER NOT NULL,
      consumed_at    INTEGER,
      media_key      TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_uploads_user ON media_uploads(user_id, created_at DESC);

    /* 异步任务 */
    CREATE TABLE IF NOT EXISTS tasks (
      id               TEXT PRIMARY KEY,
      user_id          INTEGER NOT NULL REFERENCES users(id),
      project_id       TEXT,
      node_id          TEXT,
      type             TEXT NOT NULL,
      model            TEXT NOT NULL,
      status           TEXT NOT NULL,
      provider_task_id    TEXT,
      provider_request_id TEXT,
      channel_id       TEXT,
      provider_model   TEXT,
      request          TEXT NOT NULL DEFAULT '{}',
      result           TEXT,
      error_code       TEXT,
      attempts         INTEGER NOT NULL DEFAULT 0,
      lease_until      INTEGER,
      lease_owner      TEXT,
      lease_token      INTEGER NOT NULL DEFAULT 0,
      lease_heartbeat_at INTEGER,
      usage_record_id  INTEGER,
      /* 媒体任务关联：产物资产与消耗的会员额度。可空，旧任务保持 NULL，语义不变。 */
      asset_id         TEXT,
      membership_grant_id TEXT,
      created_at       INTEGER NOT NULL,
      started_at       INTEGER,
      finished_at      INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_user ON tasks(user_id, created_at);
CREATE TABLE IF NOT EXISTS bridge_task_bindings (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  binding_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  UNIQUE (binding_id, request_id)
);
CREATE TABLE IF NOT EXISTS bridge_action_grants (
  token_hash TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES bridge_task_bindings(task_id) ON DELETE CASCADE,
  lease_token BIGINT NOT NULL,
  operation TEXT NOT NULL,
  resource TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bridge_grants_exp ON bridge_action_grants(expires_at);
CREATE TABLE IF NOT EXISTS bridge_action_challenges (
  nonce_hash TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES bridge_task_bindings(task_id) ON DELETE CASCADE,
  action_hash TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bridge_challenges_exp ON bridge_action_challenges(expires_at);
CREATE TABLE IF NOT EXISTS bridge_child_leases (
  task_id TEXT NOT NULL REFERENCES bridge_task_bindings(task_id) ON DELETE CASCADE,
  child_id TEXT NOT NULL,
  token BIGINT NOT NULL,
  status TEXT NOT NULL,
  lease_until BIGINT,
  PRIMARY KEY(task_id,child_id)
);

    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, lease_until);

    /*
     * Worker 租约：只给「必须全局唯一执行」的周期任务用（如孤儿预扣回收）。
     * token 是 fencing token：每次抢占 +1，持有者续约/提交时必须带 token，
     * 旧持有者即使进程还活着，也无法在失去租约后继续写。
     */
    CREATE INDEX IF NOT EXISTS idx_tasks_type ON tasks(user_id, type, created_at DESC);

    CREATE TABLE IF NOT EXISTS worker_leases (
      name         TEXT PRIMARY KEY,
      owner        TEXT NOT NULL,
      token        INTEGER NOT NULL,
      expires_at   INTEGER NOT NULL,
      heartbeat_at INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL
    );

    /*
     * 上游补偿（Phase 5.3H）：当「上游到底做没做」无法当场确认时，把待核对的事实
     * 落成一条记录，而不是靠猜来决定退款。
     *
     * 与 usage_records 的关系：
     *   - 钱的状态仍由 usage_records.status 表示（reserved → review → settled/refunded）；
     *   - 本表只记录「上游侧的事实」与核对进度，因此永不直接改余额。
     *
     * dedupe_key 保证同一件事只建一条：重复的取消/落库失败不会产生多条补偿。
     * lease_owner/lease_until 让多个核对 Worker 不会同时处理同一条。
     */
    CREATE TABLE IF NOT EXISTS task_compensations (
      id                  TEXT PRIMARY KEY,
      dedupe_key          TEXT NOT NULL,
      kind                TEXT NOT NULL,
      status              TEXT NOT NULL DEFAULT 'pending',
      user_id             INTEGER NOT NULL REFERENCES users(id),
      usage_record_id     INTEGER,
      task_id             TEXT,
      model               TEXT NOT NULL,
      endpoint            TEXT NOT NULL DEFAULT '',
      provider_type       TEXT,
      channel_id          TEXT,
      provider_model      TEXT,
      provider_task_id    TEXT,
      provider_request_id TEXT,
      idempotency_key     TEXT,
      attempts            INTEGER NOT NULL DEFAULT 0,
      last_error          TEXT,
      provider_result     TEXT,
      next_check_at       INTEGER NOT NULL,
      lease_owner         TEXT,
      lease_until         INTEGER,
      created_at          INTEGER NOT NULL,
      updated_at          INTEGER NOT NULL,
      resolved_at         INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_compensation_dedupe ON task_compensations(dedupe_key);
    CREATE INDEX IF NOT EXISTS idx_compensation_due ON task_compensations(status, next_check_at);
    CREATE INDEX IF NOT EXISTS idx_compensation_usage ON task_compensations(usage_record_id);

    /*
     * 客户端请求幂等（Phase 5.3I）。
     *
     * 与 usage_records 的幂等键区别：
     *   - usage_records 的键只解决「同一请求不要扣两次钱」；
     *   - 本表解决「同一逻辑请求只能创建一个业务任务」，并保存原请求的处理结果，
     *     让客户端在超时后能用同一个键拿到原结果，而不是重新创建一个任务。
     *
     * 作用域是 (user_id, endpoint, idempotency_key)：不同用户、不同接口互不影响。
     * 只保存请求指纹（sha256），不保存请求正文，避免把提示词等敏感内容落库。
     */
    CREATE TABLE IF NOT EXISTS request_idempotency (
      id                TEXT PRIMARY KEY,
      user_id           INTEGER NOT NULL REFERENCES users(id),
      endpoint          TEXT NOT NULL,
      idempotency_key   TEXT NOT NULL,
      fingerprint       TEXT NOT NULL,
      status            TEXT NOT NULL,
      acceptance        TEXT,
      task_id           TEXT,
      usage_record_id   INTEGER,
      provider_type     TEXT,
      provider_task_id  TEXT,
      attempts          INTEGER NOT NULL DEFAULT 0,
      response_status   INTEGER,
      response_code     TEXT,
      last_error        TEXT,
      unknown_reason    TEXT,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL,
      expires_at        INTEGER,
      UNIQUE (user_id, endpoint, idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS idx_idempotency_task ON request_idempotency(task_id);
    CREATE INDEX IF NOT EXISTS idx_idempotency_status ON request_idempotency(status, updated_at);

    /*
     * Provider 幂等能力验证（Phase 5.3I）。
     *
     * 「渠道配置声明支持幂等」只是配置，不是上游行为保证；只有留下验证证据的记录
     * 才能让系统在结果未知时自动重放创建请求。这里按时间追加记录，最新一条决定等级，
     * 历史记录保留用于审计（不覆盖、不删除）。
     */
    CREATE TABLE IF NOT EXISTS provider_capability_verifications (
      id             TEXT PRIMARY KEY,
      channel_id     TEXT NOT NULL,
      provider_type  TEXT NOT NULL,
      capability     TEXT NOT NULL,
      status         TEXT NOT NULL,
      evidence       TEXT NOT NULL,
      note           TEXT,
      verified_by    INTEGER,
      verified_at    INTEGER NOT NULL,
      created_at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_capability_latest
      ON provider_capability_verifications(channel_id, capability, verified_at);

    /*
     * Provider 级错误拒绝语义（Phase 5.3J）。
     *
     * 为什么不能写死在代码里：同样的 HTTP 401，OpenAI 官方是「鉴权失败、没建任务」，
     * 某个中转商可能把它包装成「上游通道异常」。把「状态码 + 错误类型」的拒绝语义
     * 变成**按 Provider / 渠道维护、必须留下验证证据**的规则，未验证的规则一律
     * 只读不用 —— 它永远不会触发自动退款。
     *
     * semantics：not_accepted（有证据证明未受理）| unknown（明确按未知处理）
     * status：unverified（默认）| verified（可用于自动退款）| disabled（停用）
     */
    CREATE TABLE IF NOT EXISTS provider_error_rules (
      id            TEXT PRIMARY KEY,
      dedupe_key    TEXT NOT NULL,
      scope         TEXT NOT NULL,
      provider_type TEXT NOT NULL,
      channel_id    TEXT,
      status_min    INTEGER NOT NULL,
      status_max    INTEGER NOT NULL,
      error_type    TEXT,
      semantics     TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'unverified',
      evidence      TEXT,
      note          TEXT,
      version       INTEGER NOT NULL DEFAULT 1,
      verified_at   INTEGER,
      verified_by   INTEGER,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_error_rule_dedupe ON provider_error_rules(dedupe_key);
    CREATE INDEX IF NOT EXISTS idx_error_rule_lookup
      ON provider_error_rules(provider_type, channel_id, status);



    /* ---------------- P1：统一渠道管理 ---------------- */

    /* 渠道：一条记录 = 一个上游连接（可以是 OpenAI/Anthropic/Gemini/New-API/自建） */
    CREATE TABLE IF NOT EXISTS channels (
      id                   TEXT PRIMARY KEY,
      name                 TEXT NOT NULL,
      provider_type        TEXT NOT NULL,
      base_url             TEXT NOT NULL DEFAULT '',
      api_key_cipher       TEXT,
      api_key_hint         TEXT NOT NULL DEFAULT '',
      api_key_version      INTEGER NOT NULL DEFAULT 1,
      api_key_updated_at   INTEGER,
      status               TEXT NOT NULL DEFAULT 'enabled',
      priority             INTEGER NOT NULL DEFAULT 100,
      weight               INTEGER NOT NULL DEFAULT 100,
      max_concurrency      INTEGER NOT NULL DEFAULT 16,
      timeout_ms           INTEGER NOT NULL DEFAULT 120000,
      connect_timeout_ms   INTEGER NOT NULL DEFAULT 10000,
      extra_headers        TEXT NOT NULL DEFAULT '{}',
      provider_options     TEXT NOT NULL DEFAULT '{}',
      health_status        TEXT NOT NULL DEFAULT 'unknown',
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      last_health_check_at INTEGER,
      last_error           TEXT,
      source               TEXT NOT NULL DEFAULT 'manual',
      created_at           INTEGER NOT NULL,
      updated_at           INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_channels_status ON channels(status, priority DESC);

    /* 渠道模型：逻辑模型 ↔ 上游模型名 + 该渠道的真实能力与成本 */
    CREATE TABLE IF NOT EXISTS channel_models (
      id                        INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id                TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      model_id                  TEXT NOT NULL,
      provider_model            TEXT NOT NULL,
      enabled                   INTEGER NOT NULL DEFAULT 1,
      context_length            INTEGER,
      max_output_tokens         INTEGER,
      supports_streaming        INTEGER NOT NULL DEFAULT 1,
      supports_vision           INTEGER NOT NULL DEFAULT 0,
      supports_tools            INTEGER NOT NULL DEFAULT 0,
      supports_video            INTEGER NOT NULL DEFAULT 0,
      upstream_in_micros_per_1k INTEGER NOT NULL DEFAULT 0,
      upstream_out_micros_per_1k INTEGER NOT NULL DEFAULT 0,
      upstream_call_micros      INTEGER NOT NULL DEFAULT 0,
      params_override           TEXT NOT NULL DEFAULT '{}',
      created_at                INTEGER NOT NULL,
      updated_at                INTEGER NOT NULL,
      UNIQUE (channel_id, provider_model)
    );
    CREATE INDEX IF NOT EXISTS idx_channel_models_model ON channel_models(model_id, enabled);
    CREATE INDEX IF NOT EXISTS idx_channel_models_channel ON channel_models(channel_id);

    /* 路由决策：每次尝试一条，记录为什么选它、为什么淘汰别人 */
    CREATE TABLE IF NOT EXISTS route_decisions (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id     TEXT,
      user_id        INTEGER,
      endpoint       TEXT NOT NULL,
      model_id       TEXT NOT NULL,
      channel_id     TEXT,
      provider_model TEXT,
      attempt        INTEGER NOT NULL DEFAULT 1,
      reason         TEXT NOT NULL,
      candidates     TEXT NOT NULL DEFAULT '[]',
      status         TEXT NOT NULL,
      error_code     TEXT,
      key_source     TEXT NOT NULL DEFAULT 'platform',
      byok_key_id    TEXT,
      latency_ms     INTEGER NOT NULL DEFAULT 0,
      created_at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_route_created ON route_decisions(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_route_channel ON route_decisions(channel_id, created_at DESC);

    /* 渠道 × 模型 的日用量与成本（售价与成本分开累计） */
    CREATE TABLE IF NOT EXISTS channel_model_usage_daily (
      channel_id           TEXT NOT NULL,
      day                  INTEGER NOT NULL,
      model_id             TEXT NOT NULL,
      requests             INTEGER NOT NULL DEFAULT 0,
      success              INTEGER NOT NULL DEFAULT 0,
      failed               INTEGER NOT NULL DEFAULT 0,
      prompt_tokens        INTEGER NOT NULL DEFAULT 0,
      completion_tokens    INTEGER NOT NULL DEFAULT 0,
      upstream_cost_micros INTEGER NOT NULL DEFAULT 0,
      sales_cents          INTEGER NOT NULL DEFAULT 0,
      latency_sum_ms       INTEGER NOT NULL DEFAULT 0,
      latency_samples      INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (channel_id, day, model_id)
    );
    CREATE INDEX IF NOT EXISTS idx_channel_usage_day ON channel_model_usage_daily(day, channel_id);

    /* 健康检查历史（定期裁剪，避免无限增长） */
    CREATE TABLE IF NOT EXISTS channel_health_checks (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id  TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      ok          INTEGER NOT NULL,
      status_code INTEGER,
      latency_ms  INTEGER NOT NULL DEFAULT 0,
      error       TEXT,
      checked_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_health_channel ON channel_health_checks(channel_id, checked_at DESC);

    /* ---------------- P1-2：BYOK 用户自带密钥 ---------------- */

    /* 用户密钥：与平台渠道密钥完全隔离（不同主密钥、不同 AAD 命名空间、不同访问主体） */
    CREATE TABLE IF NOT EXISTS user_api_keys (
      id               TEXT PRIMARY KEY,
      user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name             TEXT NOT NULL,
      provider_type    TEXT NOT NULL,
      base_url         TEXT NOT NULL DEFAULT '',
      api_key_cipher   TEXT,
      api_key_hint     TEXT NOT NULL DEFAULT '',
      api_key_version  INTEGER NOT NULL DEFAULT 1,
      is_default       INTEGER NOT NULL DEFAULT 0,
      last_test_at     INTEGER,
      last_test_ok     INTEGER,
      last_error       TEXT,
      last_used_at     INTEGER,
      last_call_status TEXT,
      call_count       INTEGER NOT NULL DEFAULT 0,
      fail_count       INTEGER NOT NULL DEFAULT 0,
      models_migrated_at INTEGER,
      deleted_at       INTEGER,
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_byok_user ON user_api_keys(user_id, deleted_at, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_byok_default
      ON user_api_keys(user_id) WHERE is_default = 1 AND deleted_at IS NULL;

    /* BYOK 渠道的模型映射：一条 = 该渠道提供的一个逻辑模型 + 上游真实名称 */
    CREATE TABLE IF NOT EXISTS user_key_models (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      key_id         TEXT NOT NULL REFERENCES user_api_keys(id) ON DELETE CASCADE,
      model_id       TEXT NOT NULL,
      provider_model TEXT NOT NULL,
      model_source   TEXT NOT NULL DEFAULT 'catalog',
      enabled        INTEGER NOT NULL DEFAULT 1,
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL,
      UNIQUE (key_id, model_id)
    );
    CREATE INDEX IF NOT EXISTS idx_key_models_key ON user_key_models(key_id, model_id);

    /* 用户自定义逻辑模型：只属于创建者，平台目录与平台渠道都不读取 */
    CREATE TABLE IF NOT EXISTS user_models (
      id                   TEXT PRIMARY KEY,
      user_id              INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name                 TEXT NOT NULL,
      provider_type        TEXT NOT NULL,
      capability           TEXT NOT NULL,
      supports_streaming   INTEGER NOT NULL DEFAULT 0,
      supports_vision      INTEGER NOT NULL DEFAULT 0,
      supports_tools       INTEGER NOT NULL DEFAULT 0,
      context_length       INTEGER,
      max_output_tokens    INTEGER,
      supported_parameters TEXT NOT NULL DEFAULT '[]',
      created_at           INTEGER NOT NULL,
      updated_at           INTEGER NOT NULL,
      deleted_at           INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_user_models_user ON user_models(user_id, deleted_at, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_user_models_name
      ON user_models(user_id, name) WHERE deleted_at IS NULL;

    /* ---------------- P1-5：BYOK 资源配额 ---------------- */

    CREATE TABLE IF NOT EXISTS byok_quota_plans (
      id                       TEXT PRIMARY KEY,
      name                     TEXT NOT NULL,
      description              TEXT NOT NULL DEFAULT '',
      enabled                  INTEGER NOT NULL DEFAULT 1,
      is_default               INTEGER NOT NULL DEFAULT 0,
      version                  INTEGER NOT NULL DEFAULT 1,
      qps                      INTEGER NOT NULL,
      burst                    INTEGER NOT NULL,
      max_concurrent           INTEGER NOT NULL,
      daily_requests           INTEGER NOT NULL,
      image_daily              INTEGER NOT NULL,
      image_concurrent         INTEGER NOT NULL,
      audio_daily              INTEGER NOT NULL,
      audio_concurrent         INTEGER NOT NULL,
      stream_concurrent        INTEGER NOT NULL,
      stream_idle_timeout_ms   INTEGER NOT NULL,
      stream_max_duration_ms   INTEGER NOT NULL,
      request_timeout_ms       INTEGER NOT NULL,
      max_chat_request_bytes   INTEGER NOT NULL,
      max_image_request_bytes  INTEGER NOT NULL,
      max_audio_request_bytes  INTEGER NOT NULL,
      max_response_bytes       INTEGER NOT NULL,
      created_at               INTEGER NOT NULL,
      updated_at               INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_byok_quota_plan_default
      ON byok_quota_plans(is_default) WHERE is_default = 1;

    CREATE TABLE IF NOT EXISTS byok_quota_usage_daily (
      user_id          INTEGER NOT NULL,
      day              INTEGER NOT NULL,
      requests         INTEGER NOT NULL DEFAULT 0,
      chat_requests    INTEGER NOT NULL DEFAULT 0,
      image_requests   INTEGER NOT NULL DEFAULT 0,
      audio_requests   INTEGER NOT NULL DEFAULT 0,
      stream_requests  INTEGER NOT NULL DEFAULT 0,
      rejected         INTEGER NOT NULL DEFAULT 0,
      updated_at       INTEGER NOT NULL,
      PRIMARY KEY (user_id, day)
    );

    /* 持久化准入账本：幂等 + Redis 丢失后的日计数恢复依据 */
    CREATE TABLE IF NOT EXISTS byok_quota_admissions (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id           TEXT NOT NULL UNIQUE,
      user_id              INTEGER NOT NULL,
      day                  INTEGER NOT NULL,
      category             TEXT NOT NULL,
      idempotency_key_hash TEXT,
      counted              INTEGER NOT NULL DEFAULT 1,
      created_at           INTEGER NOT NULL,
      mirrored_at          INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_byok_quota_admissions_idem
      ON byok_quota_admissions(user_id, idempotency_key_hash)
      WHERE idempotency_key_hash IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_byok_quota_admissions_user_day
      ON byok_quota_admissions(user_id, day, category);
    CREATE INDEX IF NOT EXISTS idx_byok_quota_admissions_unmirrored
      ON byok_quota_admissions(mirrored_at) WHERE mirrored_at IS NULL;

    CREATE TABLE IF NOT EXISTS byok_quota_events (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id    TEXT,
      user_id       INTEGER NOT NULL,
      dimension     TEXT NOT NULL,
      outcome       TEXT NOT NULL,
      limit_value   INTEGER,
      observed      INTEGER,
      endpoint      TEXT NOT NULL,
      model_id      TEXT,
      model_source  TEXT,
      retry_after   INTEGER,
      created_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_byok_quota_events_user
      ON byok_quota_events(user_id, created_at DESC);

    /* ---------------- v1.0 F：全局资产中心（旧 assets 表只加可空列，见文末补列） ---------------- */

    CREATE TABLE IF NOT EXISTS asset_versions (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL REFERENCES users(id),
      asset_id   TEXT NOT NULL,
      version    INTEGER NOT NULL,
      snapshot   TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (user_id, asset_id, version)
    );

    /* 引用追踪：哪个项目 / 分镜 / 工作流 / 任务使用了该资产 */
    CREATE TABLE IF NOT EXISTS asset_refs (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL REFERENCES users(id),
      asset_id   TEXT NOT NULL,
      ref_type   TEXT NOT NULL,
      ref_id     TEXT NOT NULL,
      task_id    TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE (user_id, asset_id, ref_type, ref_id)
    );

    /* 本地 localforage 旧 ID → 云端资产 ID 的映射；同一条本地记录只迁移一次 */
    CREATE TABLE IF NOT EXISTS asset_local_mappings (
      user_id     INTEGER NOT NULL REFERENCES users(id),
      local_id    TEXT NOT NULL,
      asset_id    TEXT NOT NULL,
      local_hash  TEXT,
      migrated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, local_id)
    );

    /* 迁移日志：每次批量迁移逐条留痕，可回退（按 batch_id 找到新建资产） */
    CREATE TABLE IF NOT EXISTS asset_migrations (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL REFERENCES users(id),
      batch_id   TEXT NOT NULL,
      local_id   TEXT NOT NULL,
      asset_id   TEXT,
      action     TEXT NOT NULL,
      status     TEXT NOT NULL,
      detail     TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_asset_migrations_batch ON asset_migrations(user_id, batch_id);

    /* ---------------- v1.0 H：短剧工坊（前端原本只存浏览器本地） ---------------- */

    CREATE TABLE IF NOT EXISTS drama_projects (
      id          TEXT PRIMARY KEY,
      user_id     INTEGER NOT NULL REFERENCES users(id),
      title       TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status      TEXT NOT NULL DEFAULT 'draft',
      source_type TEXT,
      source_text TEXT,
      analysis    TEXT NOT NULL DEFAULT '{}',
      settings    TEXT NOT NULL DEFAULT '{}',
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      deleted_at  INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_drama_projects_user ON drama_projects(user_id, deleted_at, updated_at DESC);

    CREATE TABLE IF NOT EXISTS drama_episodes (
      id         TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id),
      project_id TEXT NOT NULL,
      number     INTEGER NOT NULL,
      title      TEXT NOT NULL DEFAULT '',
      synopsis   TEXT NOT NULL DEFAULT '',
      script     TEXT NOT NULL DEFAULT '',
      status     TEXT NOT NULL DEFAULT 'draft',
      version    INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (project_id, number)
    );

    /* 角色 / 场景 / 道具：统一结构，kind 区分；asset_id 关联全局资产中心 */
    CREATE TABLE IF NOT EXISTS drama_assets (
      id          TEXT PRIMARY KEY,
      user_id     INTEGER NOT NULL REFERENCES users(id),
      project_id  TEXT NOT NULL,
      episode_id  TEXT,
      kind        TEXT NOT NULL,
      name        TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      asset_id    TEXT,
      traits      TEXT NOT NULL DEFAULT '{}',
      confirmed   INTEGER NOT NULL DEFAULT 0,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_drama_assets_project ON drama_assets(user_id, project_id, kind);

    /* 分镜：结构化字段放 data（JSON），服务端只管归属、版本与状态 */
    CREATE TABLE IF NOT EXISTS drama_shots (
      id          TEXT PRIMARY KEY,
      user_id     INTEGER NOT NULL REFERENCES users(id),
      project_id  TEXT NOT NULL,
      episode_id  TEXT NOT NULL,
      number      INTEGER NOT NULL,
      status      TEXT NOT NULL DEFAULT 'draft',
      version     INTEGER NOT NULL DEFAULT 1,
      data        TEXT NOT NULL DEFAULT '{}',
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      UNIQUE (episode_id, number)
    );

    CREATE TABLE IF NOT EXISTS drama_shot_versions (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL REFERENCES users(id),
      shot_id    TEXT NOT NULL,
      version    INTEGER NOT NULL,
      data       TEXT NOT NULL,
      note       TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE (shot_id, version)
    );

    CREATE TABLE IF NOT EXISTS drama_generation_records (
      id         TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id),
      project_id TEXT NOT NULL,
      episode_id TEXT,
      shot_id    TEXT,
      kind       TEXT NOT NULL,
      task_id    TEXT,
      asset_id   TEXT,
      status     TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_drama_gen_project ON drama_generation_records(user_id, project_id, created_at DESC);

    /* ---------------- v1.0 I：案例广场与审核 ---------------- */

    CREATE TABLE IF NOT EXISTS discovery_cases (
      id              TEXT PRIMARY KEY,
      user_id         INTEGER NOT NULL REFERENCES users(id),
      title           TEXT NOT NULL,
      description     TEXT NOT NULL DEFAULT '',
      category        TEXT NOT NULL DEFAULT 'other',
      cover_media_key TEXT,
      video_media_key TEXT,
      prompt          TEXT NOT NULL DEFAULT '',
      model           TEXT NOT NULL DEFAULT '',
      params          TEXT NOT NULL DEFAULT '{}',
      ref_assets     TEXT NOT NULL DEFAULT '[]',
      workflow        TEXT NOT NULL DEFAULT '{}',
      status          TEXT NOT NULL DEFAULT 'pending',
      review_note     TEXT,
      published_at    INTEGER,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_discovery_status ON discovery_cases(status, category, published_at DESC);

    CREATE TABLE IF NOT EXISTS discovery_reviews (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      case_id     TEXT NOT NULL,
      reviewer_id INTEGER NOT NULL,
      action      TEXT NOT NULL,
      note        TEXT,
      created_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS discovery_favorites (
      user_id    INTEGER NOT NULL REFERENCES users(id),
      case_id    TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, case_id)
    );

    /* ---------------- v1.0 G：Agent / Skill 云端运行时 ---------------- */

    CREATE TABLE IF NOT EXISTS skills (
      id          TEXT PRIMARY KEY,
      owner_id    INTEGER NOT NULL REFERENCES users(id),
      name        TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      permissions TEXT NOT NULL DEFAULT '[]',
      scope       TEXT NOT NULL DEFAULT '[]',
      budget_cents INTEGER NOT NULL DEFAULT 0,
      status      TEXT NOT NULL DEFAULT 'draft',
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS skill_versions (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      skill_id     TEXT NOT NULL,
      version      INTEGER NOT NULL,
      manifest     TEXT NOT NULL,
      checksum     TEXT NOT NULL,
      published_at INTEGER,
      created_at   INTEGER NOT NULL,
      UNIQUE (skill_id, version)
    );

    CREATE TABLE IF NOT EXISTS agents (
      id          TEXT PRIMARY KEY,
      owner_id    INTEGER NOT NULL REFERENCES users(id),
      name        TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      skill_ids   TEXT NOT NULL DEFAULT '[]',
      config      TEXT NOT NULL DEFAULT '{}',
      status      TEXT NOT NULL DEFAULT 'draft',
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS movra_agent_threads (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      running INTEGER NOT NULL DEFAULT 0,
      payload TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_movra_agent_threads_project
      ON movra_agent_threads (user_id, project_id, updated_at DESC);
    CREATE TABLE IF NOT EXISTS movra_agent_settings (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);

    CREATE TABLE IF NOT EXISTS agent_runs (
      id              TEXT PRIMARY KEY,
      user_id         INTEGER NOT NULL REFERENCES users(id),
      agent_id        TEXT NOT NULL,
      skill_version_id INTEGER,
      status          TEXT NOT NULL DEFAULT 'queued',
      budget_cents    INTEGER NOT NULL DEFAULT 0,
      spent_cents     INTEGER NOT NULL DEFAULT 0,
      context         TEXT NOT NULL DEFAULT '{}',
      error           TEXT,
      created_at      INTEGER NOT NULL,
      started_at      INTEGER,
      finished_at     INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_agent_runs_user ON agent_runs(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS agent_run_steps (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id     TEXT NOT NULL,
      seq        INTEGER NOT NULL,
      kind       TEXT NOT NULL,
      status     TEXT NOT NULL DEFAULT 'pending',
      input      TEXT NOT NULL DEFAULT '{}',
      output     TEXT NOT NULL DEFAULT '{}',
      cost_cents INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      UNIQUE (run_id, seq)
    );

    CREATE TABLE IF NOT EXISTS agent_run_approvals (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id      TEXT NOT NULL,
      step_id     INTEGER NOT NULL,
      status      TEXT NOT NULL DEFAULT 'pending',
      requester_id INTEGER NOT NULL,
      approver_id INTEGER,
      note        TEXT,
      created_at  INTEGER NOT NULL,
      decided_at  INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_agent_approvals_pending ON agent_run_approvals(status) WHERE status = 'pending';
  `);

  // v1.0 F：全局资产中心对旧 assets 表只做可空扩展，不改既有列与语义
  const assetCenterColumns = conn.prepare(`PRAGMA table_info(assets)`).all() as Array<{ name: string }>;
  for (const [name, ddl] of [
    ["asset_type", "TEXT"],
    ["project_id", "TEXT"],
    ["version", "INTEGER NOT NULL DEFAULT 1"],
    ["permissions", "TEXT NOT NULL DEFAULT '{}'"],
    ["storage_location", "TEXT"],
    ["legacy_local_id", "TEXT"],
  ] as Array<[string, string]>) {
    if (!assetCenterColumns.some((column) => column.name === name)) {
      conn.exec(`ALTER TABLE assets ADD COLUMN ${name} ${ddl}`);
    }
  }
  conn.exec(`CREATE INDEX IF NOT EXISTS idx_assets_center ON assets(user_id, asset_type, updated_at DESC)`);

  // 模型注册中心字段（P3）：渠道类型、参数约束、能力细项、会员权限
  const registryModelColumns = conn.prepare(`PRAGMA table_info(models)`).all() as Array<{ name: string }>;
  for (const [name, ddl] of [
    ["channel", "TEXT NOT NULL DEFAULT 'api'"],
    ["constraints", "TEXT NOT NULL DEFAULT '{}'"],
    ["capability_detail", "TEXT NOT NULL DEFAULT '[]'"],
    ["access_tier", "TEXT NOT NULL DEFAULT 'free'"],
  ] as Array<[string, string]>) {
    if (!registryModelColumns.some((column) => column.name === name)) {
      conn.exec(`ALTER TABLE models ADD COLUMN ${name} ${ddl}`);
    }
  }

  // 轻量迁移：已有库补列（本项目尚未上线，不做历史数据回填）
  const columns = conn.prepare(`PRAGMA table_info(projects)`).all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "connection_count")) {
    conn.exec(`ALTER TABLE projects ADD COLUMN connection_count INTEGER NOT NULL DEFAULT 0`);
  }

  // 老库先补任务关联字段，再创建依赖 asset_id 的索引。
  const taskColumns = conn.prepare(`PRAGMA table_info(tasks)`).all() as Array<{ name: string }>;
  for (const name of ["provider_request_id", "asset_id", "membership_grant_id"]) {
    if (!taskColumns.some((column) => column.name === name)) {
      conn.exec(`ALTER TABLE tasks ADD COLUMN ${name} TEXT`);
    }
  }
  conn.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_asset ON tasks(asset_id) WHERE asset_id IS NOT NULL`);

  // Phase 5.3：任务租约归属与 fencing token（老库补列）
  const taskLeaseColumns = conn.prepare(`PRAGMA table_info(tasks)`).all() as Array<{ name: string }>;
  for (const [name, ddl] of [
    ["lease_owner", "TEXT"],
    ["lease_token", "INTEGER NOT NULL DEFAULT 0"],
    ["lease_heartbeat_at", "INTEGER"],
  ] as Array<[string, string]>) {
    if (!taskLeaseColumns.some((column) => column.name === name)) {
      conn.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${ddl}`);
    }
  }

  // 订单币种（老库补列）
  const orderColumns = conn.prepare(`PRAGMA table_info(point_orders)`).all() as Array<{ name: string }>;
  if (!orderColumns.some((column) => column.name === "currency")) {
    conn.exec(`ALTER TABLE point_orders ADD COLUMN currency TEXT NOT NULL DEFAULT 'CNY'`);
  }

  // 收费内测：套餐可显式赠送生成额度。默认 0，不对既有套餐或历史订单做隐式兑换。
  const packageColumns = conn.prepare(`PRAGMA table_info(point_packages)`).all() as Array<{ name: string }>;
  if (!packageColumns.some((column) => column.name === "credit_cents")) {
    conn.exec(`ALTER TABLE point_packages ADD COLUMN credit_cents INTEGER NOT NULL DEFAULT 0`);
  }
  if (!orderColumns.some((column) => column.name === "credit_cents")) {
    conn.exec(`ALTER TABLE point_orders ADD COLUMN credit_cents INTEGER NOT NULL DEFAULT 0`);
  }
  if (!orderColumns.some((column) => column.name === "credit_transaction_id")) {
    conn.exec(`ALTER TABLE point_orders ADD COLUMN credit_transaction_id INTEGER`);
  }

  // 积分系统：老库补列（新库建表时已带）
  const userColumns = conn.prepare(`PRAGMA table_info(users)`).all() as Array<{ name: string }>;
  if (!userColumns.some((column) => column.name === "points")) {
    conn.exec(`ALTER TABLE users ADD COLUMN points INTEGER NOT NULL DEFAULT 0`);
  }

  /* ---------------- P1：渠道管理补列 ---------------- */
  const modelColumns = conn.prepare(`PRAGMA table_info(models)`).all() as Array<{ name: string }>;
  const modelAdds: Array<[string, string]> = [
    ["context_length", "INTEGER"],
    ["max_output_tokens", "INTEGER"],
    ["supports_vision", "INTEGER NOT NULL DEFAULT 0"],
    ["supports_tools", "INTEGER NOT NULL DEFAULT 0"],
    ["supports_video", "INTEGER NOT NULL DEFAULT 0"],
  ];
  for (const [name, ddl] of modelAdds) {
    if (!modelColumns.some((column) => column.name === name)) {
      conn.exec(`ALTER TABLE models ADD COLUMN ${name} ${ddl}`);
    }
  }

  const usageColumns = conn.prepare(`PRAGMA table_info(usage_records)`).all() as Array<{ name: string }>;
  const usageAdds: Array<[string, string]> = [
    ["channel_id", "TEXT"],
    ["provider_model", "TEXT"],
    ["upstream_cost_micros", "INTEGER NOT NULL DEFAULT 0"],
    ["route_reason", "TEXT"],
  ];
  for (const [name, ddl] of usageAdds) {
    if (!usageColumns.some((column) => column.name === name)) {
      conn.exec(`ALTER TABLE usage_records ADD COLUMN ${name} ${ddl}`);
    }
  }

  const taskColumnsP1 = conn.prepare(`PRAGMA table_info(tasks)`).all() as Array<{ name: string }>;
  for (const name of ["channel_id", "provider_model"]) {
    if (!taskColumnsP1.some((column) => column.name === name)) {
      conn.exec(`ALTER TABLE tasks ADD COLUMN ${name} TEXT`);
    }
  }

  // BYOK：调用来源标记（历史数据默认归为 platform）
  // Phase 5.3G：人工复核字段（老库补列）
  const usageReviewColumns = conn.prepare(`PRAGMA table_info(usage_records)`).all() as Array<{ name: string }>;
  for (const [name, ddl] of [
    ["review_reason", "TEXT"],
    ["reviewed_at", "INTEGER"],
    ["reviewed_by", "INTEGER"],
    ["review_note", "TEXT"],
  ] as Array<[string, string]>) {
    if (!usageReviewColumns.some((column) => column.name === name)) {
      conn.exec(`ALTER TABLE usage_records ADD COLUMN ${name} ${ddl}`);
    }
  }

  const usageColumnsP1 = conn.prepare(`PRAGMA table_info(usage_records)`).all() as Array<{ name: string }>;
  for (const [name, ddl] of [
    ["key_source", "TEXT NOT NULL DEFAULT 'platform'"],
    ["byok_key_id", "TEXT"],
  ] as Array<[string, string]>) {
    if (!usageColumnsP1.some((column) => column.name === name)) {
      conn.exec(`ALTER TABLE usage_records ADD COLUMN ${name} ${ddl}`);
    }
  }

  const routeColumnsP1 = conn.prepare(`PRAGMA table_info(route_decisions)`).all() as Array<{ name: string }>;
  for (const [name, ddl] of [
    ["key_source", "TEXT NOT NULL DEFAULT 'platform'"],
    ["byok_key_id", "TEXT"],
  ] as Array<[string, string]>) {
    if (!routeColumnsP1.some((column) => column.name === name)) {
      conn.exec(`ALTER TABLE route_decisions ADD COLUMN ${name} ${ddl}`);
    }
  }

  // BYOK 渠道化：模型迁移标记（P1-2 老 Key 只自动补齐一次）
  const keyColumns = conn.prepare(`PRAGMA table_info(user_api_keys)`).all() as Array<{ name: string }>;
  if (!keyColumns.some((column) => column.name === "models_migrated_at")) {
    conn.exec(`ALTER TABLE user_api_keys ADD COLUMN models_migrated_at INTEGER`);
  }

  // BYOK 自定义模型：绑定来源（老数据全部视为平台目录）
  const keyModelColumns = conn.prepare(`PRAGMA table_info(user_key_models)`).all() as Array<{ name: string }>;
  if (!keyModelColumns.some((column) => column.name === "model_source")) {
    conn.exec(`ALTER TABLE user_key_models ADD COLUMN model_source TEXT NOT NULL DEFAULT 'catalog'`);
  }

  // BYOK 资源配额：用户计划与覆盖
  const userQuotaColumns = conn.prepare(`PRAGMA table_info(users)`).all() as Array<{ name: string }>;
  if (!userQuotaColumns.some((column) => column.name === "byok_quota_plan_id")) {
    conn.exec(`ALTER TABLE users ADD COLUMN byok_quota_plan_id TEXT`);
  }
  if (!userQuotaColumns.some((column) => column.name === "byok_quota_overrides")) {
    conn.exec(`ALTER TABLE users ADD COLUMN byok_quota_overrides TEXT NOT NULL DEFAULT '{}'`);
  }
}

/** 仅测试用 */
export function useMemoryDb(): void {
  instance = new DatabaseSync(":memory:");
  instance.exec("PRAGMA foreign_keys = ON;");
  migrate(instance);
}

export function closeDb(): void {
  instance?.close();
  instance = null;
}

/* ------------------------------ 小工具 ------------------------------ */

export function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
