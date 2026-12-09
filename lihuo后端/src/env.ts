import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_MIN_VERSION } from "node:tls";

/**
 * 运行时配置：全部来自环境变量，代码里不硬编码任何密钥。
 * 生产部署前请对照 README 的「上线前检查」逐项确认。
 */

function readEnv(name: string, fallback = ""): string {
  return (process.env[name] ?? fallback).trim();
}

function readNum(name: string, fallback: number): number {
  const raw = Number(readEnv(name));
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

function readBool(name: string, fallback = false): boolean {
  const raw = readEnv(name).toLowerCase();
  if (!raw) return fallback;
  return raw === "1" || raw === "true" || raw === "yes";
}

/** 允许 0 的整数（额度、上限这类 0 有语义的配置） */
function readInt(name: string, fallback: number): number {
  const raw = readEnv(name);
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

/**
 * 有上下限的整数配置。
 *
 * 与 readNum 的区别：非法值**不静默回退**。调用方拿到 `invalid=true` 后必须
 * 让启动失败（见 assertCriticalConfig）——「宽限期写错却按默认值跑」会让
 * 退款判定的时间窗与运维以为的不一致，属于必须暴露的配置错误。
 */
function readBoundedInt(
  name: string,
  fallback: number,
  min: number,
  max: number,
): { value: number; raw: string; configured: boolean; invalid: boolean } {
  const raw = readEnv(name);
  if (!raw) return { value: fallback, raw: "", configured: false, invalid: false };
  const value = Number(raw);
  const valid = Number.isInteger(value) && value >= min && value <= max;
  return { value: valid ? value : fallback, raw, configured: true, invalid: !valid };
}

/** 配额字段：允许 0（禁止）与 -1（不限），其余必须是正整数 */
function readLimit(name: string, fallback: number): number {
  const raw = readEnv(name);
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= -1 ? value : fallback;
}

function readSameSite(name: string, fallback: "lax" | "strict" | "none"): "lax" | "strict" | "none" {
  const raw = readEnv(name).toLowerCase();
  if (raw === "strict" || raw === "none" || raw === "lax") return raw;
  return fallback;
}

/** 解析可信代理：`none` 表示不信任任何代理；其余按逗号分隔的 IP/CIDR */
function readProxyList(): string[] {
  const raw = readEnv("LIHUO_TRUST_PROXY", "127.0.0.1,::1");
  if (!raw || raw.toLowerCase() === "none") return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function isProxyEntry(value: string): boolean {
  if (value === "loopback") return true;
  return /^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/.test(value) || /^[0-9a-fA-F:]+(\/\d{1,3})?$/.test(value);
}

function isWildcardProxy(value: string): boolean {
  return value === "*" || value === "0.0.0.0/0" || value === "::/0" || value === "0.0.0.0";
}

const dataDir = resolve(process.cwd(), readEnv("LIHUO_DATA_DIR", "data"));

/**
 * 数据库驱动：sqlite（默认，保持既有行为）或 postgres。
 * 非法值不会被静默降级成 sqlite —— 那会让「以为连了 PG、其实写了本地文件」这种事发生。
 */
const dbDriverRaw = readEnv("LIHUO_DB_DRIVER", "sqlite").toLowerCase();
const dbDriver: "sqlite" | "postgres" = dbDriverRaw === "postgres" || dbDriverRaw === "postgresql" ? "postgres" : "sqlite";
const dbDriverInvalid = !["", "sqlite", "postgres", "postgresql"].includes(dbDriverRaw);

/**
 * PGSSL 取值（大小写不敏感）：
 *   off        false / 0 / off / no / disable / 空
 *   verify     true / 1 / yes / on / verify / verify-full
 *   no-verify  no-verify / require / insecure（加密但不校验证书）
 * 其余一律视为配置错误：静默降级成 off 会让人误以为连接已加密。
 */
const PG_SSL_OFF = ["", "false", "0", "off", "no", "disable"];
const PG_SSL_VERIFY = ["true", "1", "yes", "on", "verify", "verify-full"];
const PG_SSL_NO_VERIFY = ["no-verify", "require", "insecure"];

function readPgSsl(): { mode: "off" | "verify" | "no-verify"; raw: string; invalid: boolean } {
  const raw = readEnv("PGSSL", "false").toLowerCase();
  if (PG_SSL_VERIFY.includes(raw)) return { mode: "verify", raw, invalid: false };
  if (PG_SSL_NO_VERIFY.includes(raw)) return { mode: "no-verify", raw, invalid: false };
  if (PG_SSL_OFF.includes(raw)) return { mode: "off", raw, invalid: false };
  return { mode: "off", raw, invalid: true };
}


/**
 * PGPORT 单独解析：readNum 在非法值时静默回退默认值，
 * 端口写错却连到 5432 会让人误判「连的是我要的库」。
 */
const pgPortRaw = readEnv("PGPORT", "5432");
const pgPortValue = Number(pgPortRaw);
const pgPortInvalid = !Number.isInteger(pgPortValue) || pgPortValue < 1 || pgPortValue > 65535;

const storageDriver = readEnv("STORAGE_DRIVER", "local").toLowerCase();
const nodeEnv = readEnv("NODE_ENV", "development");
const isProduction = nodeEnv === "production";

const gatewayTimeoutMs = readNum("NEW_API_TIMEOUT_MS", 120_000);

/**
 * 准入占位（status='creating'）的回收宽限期。
 *
 * 依据：宽限期必须覆盖「上游创建请求的最长合法耗时」，否则会把仍在创建中的
 * 请求误判为崩溃。上界取网关超时（legacy 与非渠道调用共用同一上限）
 * 再加 120 秒余量，下界 300 秒覆盖渠道默认 timeout_ms（120s）+ 建连 + 排队。
 * 该值可由 VIDEO_ADMISSION_GRACE_SECONDS 覆盖，但必须在 [120, 3600] 内。
 */
const admissionGraceDefault = Math.min(3600, Math.max(300, Math.ceil(gatewayTimeoutMs / 1000) + 120));
const admissionGrace = readBoundedInt("VIDEO_ADMISSION_GRACE_SECONDS", admissionGraceDefault, 120, 3600);

/**
 * 客户端请求幂等（Phase 5.3I）。
 * - claimTimeoutSeconds：请求记录停留在 creating 多久后可判定「进程已放弃」。
 *   必须大于一次创建请求的最长耗时，否则会把仍在处理中的请求判成孤儿。
 * - keyMaxLength：Idempotency-Key 的长度上限，防止超长键撑爆索引。
 */
const idempotencyClaimTimeout = readBoundedInt("IDEMPOTENCY_CLAIM_TIMEOUT_SECONDS", admissionGraceDefault, 60, 3600);
const idempotencyKeyMaxLength = readBoundedInt("IDEMPOTENCY_KEY_MAX_LENGTH", 128, 32, 255);

/** Review 运营阈值：全部配置化，代码里不散落魔法数字 */
const reviewAgeBuckets = readEnv("REVIEW_AGE_BUCKETS_HOURS", "1,24,72")
  .split(",")
  .map((item) => Number(item.trim()))
  .filter((value) => Number.isFinite(value) && value > 0)
  .sort((a, b) => a - b);
const reviewAlertPending = readBoundedInt("REVIEW_ALERT_PENDING_THRESHOLD", 50, 1, 100000);
const reviewAlertMaxWait = readBoundedInt("REVIEW_ALERT_MAX_WAIT_HOURS", 24, 1, 720);

export const env = {
  nodeEnv,
  port: readNum("LIHUO_PORT", 3100),
  host: readEnv("LIHUO_HOST", "0.0.0.0"),
  dataDir,
  dbPath: resolve(dataDir, readEnv("LIHUO_DB_FILE", "lihuo.db")),

  /**
   * 数据库驱动与连接配置。
   * 密码只从环境变量读取，不写默认值；日志与错误信息里不得出现密码或完整连接串。
   */
  db: {
    driver: dbDriver,
    driverRaw: dbDriverRaw,
    driverInvalid: dbDriverInvalid,
    /** 启动时自动跑迁移必须显式开启，默认关闭（避免误在生产启动时改结构） */
    autoMigrate: readBool("LIHUO_DB_AUTO_MIGRATE", false),
    postgres: {
      host: readEnv("PGHOST", "127.0.0.1"),
      port: pgPortInvalid ? 5432 : pgPortValue,
      portRaw: pgPortRaw,
      portInvalid: pgPortInvalid,
      database: readEnv("PGDATABASE", "lihuo"),
      user: readEnv("PGUSER", "lihuo"),
      password: readEnv("PGPASSWORD", ""),
      ssl: readPgSsl(),
      max: readNum("PGPOOL_MAX", 10),
      idleTimeoutMs: readNum("PGPOOL_IDLE_TIMEOUT_MS", 10_000),
      connectionTimeoutMs: readNum("PGPOOL_CONNECTION_TIMEOUT_MS", 5_000),
    },
  },

  /** 对外域名：拼签名地址用，不带结尾斜杠 */
  publicOrigin: readEnv("LIHUO_PUBLIC_ORIGIN", `http://127.0.0.1:${readNum("LIHUO_PORT", 3100)}`).replace(/\/+$/, ""),

  sessionCookieName: readEnv("LIHUO_COOKIE_NAME", "lihuo_session"),
  cookieSecure: readBool("LIHUO_COOKIE_SECURE", false),
  cookieSameSite: readSameSite("LIHUO_COOKIE_SAMESITE", "lax"),
  sessionTtlHours: readNum("LIHUO_SESSION_TTL_HOURS", 168),

  /** CSRF：double-submit Cookie + Origin 校验（见 src/core/csrf.ts） */
  csrf: {
    cookieName: readEnv("LIHUO_CSRF_COOKIE", "lihuo_csrf"),
    headerName: readEnv("LIHUO_CSRF_HEADER", "x-csrf-token"),
    /** 默认开启；本地工具链可直接调用 API 时可用 LIHUO_CSRF_ENFORCE=false 关闭 */
    enforce: readBool("LIHUO_CSRF_ENFORCE", true),
  },

  /**
   * 可信代理：只有来自这些地址/网段的 X-Forwarded-* 才会被采信。
   * 默认只信任本机；容器编排请显式传入代理所在网段，直连部署填 none。
   */
  trustProxy: readProxyList(),
  trustProxyConfigured: Boolean(readEnv("LIHUO_TRUST_PROXY")),

  /** 是否允许自助注册；开放时建议同时配置邀请码 */
  allowRegister: readBool("LIHUO_ALLOW_REGISTER", false),
  inviteCode: readEnv("LIHUO_INVITE_CODE"),

  adminUsername: readEnv("LIHUO_ADMIN_USERNAME", "admin"),
  adminPassword: readEnv("LIHUO_ADMIN_PASSWORD"),
  adminInitialQuotaCents: readInt("LIHUO_ADMIN_QUOTA_CENTS", 0),
  newUserQuotaCents: readInt("LIHUO_NEW_USER_QUOTA_CENTS", 0),
  /** 新用户注册赠送积分（虚拟点数，非人民币） */
  newUserPoints: readInt("LIHUO_NEW_USER_POINTS", 100),
  adminInitialPoints: readInt("LIHUO_ADMIN_POINTS", 1000),

  gateway: {
    baseUrl: readEnv("NEW_API_BASE_URL", "http://127.0.0.1:3001").replace(/\/+$/, ""),
    apiKey: readEnv("NEW_API_KEY"),
    timeoutMs: gatewayTimeoutMs,
    /** 本地联调用：返回假数据，不访问任何上游 */
    mock: readBool("LIHUO_MOCK_GATEWAY", false),
  },

  /**
   * 视频任务的上游一致性（Phase 5.3H）。
   *
   * - admissionGraceSeconds：creating 占位的回收宽限期（见文件顶部推导）
   * - idempotentCreate：全局声明「所有视频上游都支持 Idempotency-Key」。
   *   默认 false —— 未经验证的幂等能力不能假设，否则重试会真的重复创建任务。
   *   单渠道可用 providerOptions.videoIdempotentCreate 覆盖。
   * - compensation*：补偿核对的后台节奏与重试上限
   */
  video: {
    admissionGraceSeconds: admissionGrace.value,
    admissionGraceRaw: admissionGrace.raw,
    admissionGraceConfigured: admissionGrace.configured,
    admissionGraceInvalid: admissionGrace.invalid,
    admissionGraceDefault,
    idempotentCreate: readBool("VIDEO_CREATE_IDEMPOTENT", false),
    cancelTimeoutMs: readNum("VIDEO_CANCEL_TIMEOUT_MS", 8000),
    compensationIntervalSeconds: readNum("VIDEO_COMPENSATION_INTERVAL_SECONDS", 60),
    compensationMaxAttempts: Math.max(1, readInt("VIDEO_COMPENSATION_MAX_ATTEMPTS", 8)),
    compensationBackoffSeconds: readNum("VIDEO_COMPENSATION_BACKOFF_SECONDS", 120),
  },

  /** 客户端请求幂等（Phase 5.3I）：同键重试返回原结果，不创建第二个任务 */
  idempotency: {
    claimTimeoutSeconds: idempotencyClaimTimeout.value,
    claimTimeoutRaw: idempotencyClaimTimeout.raw,
    claimTimeoutInvalid: idempotencyClaimTimeout.invalid,
    keyMaxLength: idempotencyKeyMaxLength.value,
    keyMaxLengthRaw: idempotencyKeyMaxLength.raw,
    keyMaxLengthInvalid: idempotencyKeyMaxLength.invalid,
    /** 保留策略：只用于提示运维，不自动删除（可能仍被重试的记录不能删） */
    retentionDays: Math.max(1, readInt("IDEMPOTENCY_RETENTION_DAYS", 30)),
  },

  /** Review 运营阈值（Phase 5.3I）：统计口径与告警阈值都从这里取 */
  review: {
    ageBucketsHours: reviewAgeBuckets.length ? reviewAgeBuckets : [1, 24, 72],
    alertPendingThreshold: reviewAlertPending.value,
    alertPendingInvalid: reviewAlertPending.invalid,
    alertMaxWaitHours: reviewAlertMaxWait.value,
    alertMaxWaitInvalid: reviewAlertMaxWait.invalid,
    alertChannelSpikeCount: Math.max(1, readInt("REVIEW_ALERT_CHANNEL_SPIKE_COUNT", 20)),
    alertChannelWindowHours: Math.max(1, readInt("REVIEW_ALERT_CHANNEL_WINDOW_HOURS", 24)),
  },

  /**
   * 渠道管理（P1）
   * - keySecret：加密渠道 API Key 的主密钥，生产必须显式配置
   * - 私网/明文放行只用于自建内网网关，默认随环境：生产一律收紧
   */
  channels: {
    keySecret: readEnv("LIHUO_CHANNEL_KEY_SECRET"),
    allowPrivateHosts: readBool("LIHUO_CHANNEL_ALLOW_PRIVATE_HOSTS", !isProduction),
    allowInsecure: readBool("LIHUO_CHANNEL_ALLOW_INSECURE", !isProduction),
    /** 允许创建 mock 渠道（仅本地/测试；生产强制关闭） */
    allowMock: !isProduction && readBool("LIHUO_CHANNEL_ALLOW_MOCK", true),
    /** 健康检查轮询间隔与单渠道最小间隔（秒） */
    healthIntervalSeconds: readNum("LIHUO_CHANNEL_HEALTH_INTERVAL_SECONDS", 900),
    healthMinGapSeconds: readNum("LIHUO_CHANNEL_HEALTH_MIN_GAP_SECONDS", 300),
    healthTimeoutMs: readNum("LIHUO_CHANNEL_HEALTH_TIMEOUT_MS", 8000),
    /** 连续失败达到阈值即摘除调度 */
    failureThreshold: readNum("LIHUO_CHANNEL_FAILURE_THRESHOLD", 5),
    /** 单次请求最多尝试几个渠道（含首次） */
    maxAttempts: readNum("LIHUO_ROUTE_MAX_ATTEMPTS", 2),
  },

  /**
   * BYOK：用户自带密钥
   * - keySecret 与渠道主密钥分开，生产环境强制独立配置
   * - mock 仅非生产，用于本地路由/密钥测试
   */
  byok: {
    keySecret: readEnv("LIHUO_BYOK_KEY_SECRET"),
    allowMock: readBool("LIHUO_BYOK_ALLOW_MOCK", !isProduction),
    maxKeysPerUser: readInt("LIHUO_BYOK_MAX_KEYS", 10),
    maxModelsPerUser: readInt("LIHUO_BYOK_MAX_MODELS", 50),
    testMinGapSeconds: readNum("LIHUO_BYOK_TEST_MIN_GAP_SECONDS", 10),
    testTimeoutMs: readNum("LIHUO_BYOK_TEST_TIMEOUT_MS", 8000),
    requestTimeoutMs: readNum("LIHUO_BYOK_REQUEST_TIMEOUT_MS", 120_000),
    connectTimeoutMs: readNum("LIHUO_BYOK_CONNECT_TIMEOUT_MS", 10_000),
  },

  /**
   * BYOK 资源配额（P1-5）。
   * Redis 是实时计数权威；memory 仅允许单实例开发/测试。
   */
  byokQuota: {
    driver: (readEnv("LIHUO_BYOK_QUOTA_DRIVER", isProduction ? "redis" : "memory").toLowerCase() === "redis"
      ? "redis"
      : "memory") as "redis" | "memory",
    redisUrl: readEnv("LIHUO_REDIS_URL"),
    keyPrefix: readEnv("LIHUO_REDIS_KEY_PREFIX", "lihuo"),
    enforce: readBool("LIHUO_BYOK_QUOTA_ENFORCE", true),
    instanceCount: readInt("LIHUO_INSTANCE_COUNT", 1),
    dayTimezone: readEnv("LIHUO_BYOK_QUOTA_DAY_TZ", "UTC"),
    default: {
      qps: readLimit("LIHUO_BYOK_DEFAULT_QPS", 5),
      burst: readLimit("LIHUO_BYOK_DEFAULT_BURST", 10),
      maxConcurrent: readLimit("LIHUO_BYOK_DEFAULT_MAX_CONCURRENT", 10),
      dailyRequests: readLimit("LIHUO_BYOK_DEFAULT_DAILY_REQUESTS", 2000),
      imageDaily: readLimit("LIHUO_BYOK_DEFAULT_IMAGE_DAILY", 100),
      imageConcurrent: readLimit("LIHUO_BYOK_DEFAULT_IMAGE_CONCURRENT", 3),
      audioDaily: readLimit("LIHUO_BYOK_DEFAULT_AUDIO_DAILY", 200),
      audioConcurrent: readLimit("LIHUO_BYOK_DEFAULT_AUDIO_CONCURRENT", 3),
      streamConcurrent: readLimit("LIHUO_BYOK_DEFAULT_STREAM_CONCURRENT", 5),
      streamIdleTimeoutMs: readLimit("LIHUO_BYOK_DEFAULT_STREAM_IDLE_TIMEOUT_MS", 60_000),
      streamMaxDurationMs: readLimit("LIHUO_BYOK_DEFAULT_STREAM_MAX_DURATION_MS", 300_000),
      requestTimeoutMs: readLimit("LIHUO_BYOK_DEFAULT_REQUEST_TIMEOUT_MS", 120_000),
      maxChatRequestBytes: readLimit("LIHUO_BYOK_DEFAULT_MAX_CHAT_REQUEST_BYTES", 1024 * 1024),
      maxImageRequestBytes: readLimit("LIHUO_BYOK_DEFAULT_MAX_IMAGE_REQUEST_BYTES", 200 * 1024 * 1024),
      maxAudioRequestBytes: readLimit("LIHUO_BYOK_DEFAULT_MAX_AUDIO_REQUEST_BYTES", 10 * 1024 * 1024),
      maxResponseBytes: readLimit("LIHUO_BYOK_DEFAULT_MAX_RESPONSE_BYTES", 32 * 1024 * 1024),
    },
    global: {
      qps: readLimit("LIHUO_BYOK_GLOBAL_QPS", 100),
      burst: readLimit("LIHUO_BYOK_GLOBAL_BURST", 100),
      maxConcurrent: readLimit("LIHUO_BYOK_GLOBAL_MAX_CONCURRENT", 200),
      dailyRequests: readLimit("LIHUO_BYOK_GLOBAL_DAILY_REQUESTS", 50_000),
      imageDaily: readLimit("LIHUO_BYOK_GLOBAL_IMAGE_DAILY", 2000),
      imageConcurrent: readLimit("LIHUO_BYOK_GLOBAL_IMAGE_CONCURRENT", 100),
      audioDaily: readLimit("LIHUO_BYOK_GLOBAL_AUDIO_DAILY", 5000),
      audioConcurrent: readLimit("LIHUO_BYOK_GLOBAL_AUDIO_CONCURRENT", 100),
      streamConcurrent: readLimit("LIHUO_BYOK_GLOBAL_STREAM_CONCURRENT", 50),
    },
  },

  storage: {
    driver: storageDriver === "s3" ? "s3" : "local",
    /** 本地驱动落盘目录 */
    dir: resolve(dataDir, "media"),
    /** 签名地址有效期（秒） */
    signedTtlSeconds: readNum("STORAGE_SIGNED_TTL_SECONDS", 900),
    /** 签名密钥：换掉它等于让所有未过期的直传地址失效 */
    secret: readEnv("STORAGE_SECRET", "dev-only-secret"),
    s3: {
      endpoint: readEnv("S3_ENDPOINT"),
      /** 浏览器可达的地址；容器内地址与它对不上时分开配 */
      publicEndpoint: readEnv("S3_PUBLIC_ENDPOINT", readEnv("S3_ENDPOINT")),
      region: readEnv("S3_REGION", "us-east-1"),
      bucket: readEnv("S3_BUCKET", "lihuo"),
      accessKey: readEnv("S3_ACCESS_KEY"),
      secretKey: readEnv("S3_SECRET_KEY"),
      forcePathStyle: readBool("S3_FORCE_PATH_STYLE", true),
    },
  },

  /** 会员与 Mock 支付：真实提供方接入前，签名密钥只用于本地/Mock 联调。 */
  membership: {
    mockProvider: readEnv("LIHUO_MEMBERSHIP_PROVIDER", "mock"),
    mockSecret: readEnv("LIHUO_MEMBERSHIP_MOCK_SECRET", "lihuo-mock-secret"),
  },

  limits: {
    /** 项目保存：画布快照是 MB 级，不能沿用默认 body 上限 */
    maxProjectBytes: readNum("MAX_PROJECT_BYTES", 16 * 1024 * 1024),
    maxUploadBytes: readNum("MAX_UPLOAD_BYTES", 200 * 1024 * 1024),
    /** 单用户同时在跑的生成任务数 */
    maxConcurrentPerUser: readNum("MAX_CONCURRENT_PER_USER", 3),
    /** 单用户日消费上限（分）；0 表示不限 */
    dailyCostCapCents: readInt("DAILY_COST_CAP_CENTS", 0),
    rateLimitPerMinute: readNum("RATE_LIMIT_PER_MINUTE", 240),
    /** 单用户媒体总占用（字节） */
    mediaUserQuotaBytes: readNum("MEDIA_USER_QUOTA_BYTES", 2 * 1024 * 1024 * 1024),
    /** 单用户 24 小时内允许的签发次数，防刷签名 */
    mediaDailyUploads: readNum("MEDIA_DAILY_UPLOADS", 200),
    /** 上游同步响应体上限（JSON / 小文件） */
    maxUpstreamBytes: readNum("MAX_UPSTREAM_BYTES", 32 * 1024 * 1024),
    /** 上游产物下载上限（视频等） */
    maxArtifactBytes: readNum("MAX_ARTIFACT_BYTES", 200 * 1024 * 1024),
    /** 参与解码校验的图片最大字节数（超过不解码，直接拒绝） */
    maxImageBytes: readNum("MAX_IMAGE_BYTES", 40 * 1024 * 1024),
    /** 图片总像素上限（防尺寸炸弹） */
    maxImagePixels: readNum("MAX_IMAGE_PIXELS", 16_000_000),
    /** 图片单边上限 */
    maxImageDimension: readNum("MAX_IMAGE_DIMENSION", 12_000),
    /** 同时解码的图片数量 */
    imageDecodeConcurrency: readNum("IMAGE_DECODE_CONCURRENCY", 2),
    loginMaxAttempts: readNum("LOGIN_MAX_ATTEMPTS", 8),
    loginWindowSeconds: readNum("LOGIN_WINDOW_SECONDS", 300),
  },

  /** 视频产物下载：除官方 content 接口外允许的镜像域名（逗号分隔） */
  artifactHosts: readEnv("ARTIFACT_ALLOWED_HOSTS", "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean),

  /** 积分套餐支付：mock 前端直付（本地验收）、manual 下单后管理员确认 */
  payment: {
    driver: readEnv("PAYMENT_DRIVER", "mock").toLowerCase(),
    alipay: {
      appId: readEnv("ALIPAY_APP_ID"),
      sellerId: readEnv("ALIPAY_SELLER_ID"),
      privateKey: readEnv("ALIPAY_PRIVATE_KEY").replace(/\\n/g, "\n"),
      publicKey: readEnv("ALIPAY_PUBLIC_KEY").replace(/\\n/g, "\n"),
      notifyUrl: readEnv("ALIPAY_NOTIFY_URL", `${readEnv("LIHUO_PUBLIC_ORIGIN").replace(/\/+$/, "")}/api/payments/alipay/notify`),
      sandbox: readBool("ALIPAY_SANDBOX", false),
    },
  },

  mail: {
    driver: readEnv("MAIL_DRIVER", "console").toLowerCase() === "webhook" ? "webhook" : "console",
    webhookUrl: readEnv("MAIL_WEBHOOK_URL"),
    webhookToken: readEnv("MAIL_WEBHOOK_TOKEN"),
    from: readEnv("MAIL_FROM", "Lihuo <no-reply@lihuo.local>"),
    /** 重置链接有效期（分钟） */
    resetTtlMinutes: readNum("MAIL_RESET_TTL_MINUTES", 30),
    verifyTtlHours: readNum("MAIL_VERIFY_TTL_HOURS", 24),
  },

  /** 首次启动写入演示模型，方便本地验收；生产请关掉并自行上架模型 */
  seedDemo: readBool("LIHUO_SEED_DEMO", true),
  logLevel: readEnv("LIHUO_LOG_LEVEL", "info"),
} as const;

export function prepareDirs(): void {
  mkdirSync(dataDir, { recursive: true });
  if (env.storage.driver === "local") mkdirSync(env.storage.dir, { recursive: true });
}

/** 启动即暴露配置问题，不要等到第一个请求才发现 */
/**
 * 致命配置错误：与 assertConfig 的「提醒」不同，这些一旦出现必须阻止启动，
 * 任何环境（包括开发）都不允许带着它们跑起来。
 *
 * 为什么不能降级：
 * - LIHUO_DB_DRIVER 写错时降级成 sqlite，会让「以为连了 PG」的部署把数据写进本地文件；
 * - PGSSL 写错时降级成 off，会让「以为已加密」的连接明文传输；
 * - 生产环境 no-verify 必须显式授权，否则等于默认不校验证书。
 */
export function assertCriticalConfig(): string[] {
  const problems: string[] = [];

  if (!["mock", "manual", "alipay"].includes(env.payment.driver)) problems.push("PAYMENT_DRIVER 必须为 mock、manual 或 alipay");
  if (env.payment.driver === "alipay") {
    const { appId, sellerId, privateKey, publicKey, notifyUrl, sandbox } = env.payment.alipay;
    if (!appId || !sellerId || !privateKey || !publicKey) problems.push("支付宝支付需要配置应用 ID、商户 PID、应用私钥及支付宝公钥");
    if (!URL.canParse(notifyUrl) || new URL(notifyUrl).protocol !== "https:") problems.push("ALIPAY_NOTIFY_URL 必须是可以公网访问的 HTTPS 通知地址");
    if (isProduction && sandbox) problems.push("生产环境禁止使用支付宝沙箱");
  }

  if (env.db.driverInvalid) {
    problems.push(
      `LIHUO_DB_DRIVER=${JSON.stringify(env.db.driverRaw)} 不支持，只能是 sqlite 或 postgres（不会自动回退 SQLite）`,
    );
  }
  if (env.db.postgres.ssl.invalid) {
    problems.push(`PGSSL=${JSON.stringify(env.db.postgres.ssl.raw)} 不支持，只能是 false / true / no-verify`);
  }
  if (env.db.driver === "postgres") {
    if (!env.db.postgres.password) problems.push("LIHUO_DB_DRIVER=postgres 时必须配置 PGPASSWORD");
    if (!env.db.postgres.database) problems.push("LIHUO_DB_DRIVER=postgres 时必须配置 PGDATABASE");
    if (!env.db.postgres.host) problems.push("LIHUO_DB_DRIVER=postgres 时 PGHOST 不能为空");
    if (env.db.postgres.portInvalid) {
      problems.push(`PGPORT=${JSON.stringify(env.db.postgres.portRaw)} 不是合法端口（1-65535）`);
    }
  }
  if (env.nodeEnv === "production" && env.db.postgres.ssl.mode === "no-verify") {
    problems.push("生产环境禁止 PGSSL=no-verify（不校验证书）");
  }
  if (env.nodeEnv === "production" && env.db.driver === "postgres" && env.db.postgres.ssl.mode === "off") problems.push("生产 PostgreSQL 必须设置 PGSSL=verify-full");
  if (env.video.admissionGraceInvalid) {
    problems.push(
      `VIDEO_ADMISSION_GRACE_SECONDS=${JSON.stringify(env.video.admissionGraceRaw)} 非法：必须是 120-3600 之间的整数（不会静默回退默认值）`,
    );
  }
  if (env.idempotency.claimTimeoutInvalid) {
    problems.push(
      `IDEMPOTENCY_CLAIM_TIMEOUT_SECONDS=${JSON.stringify(env.idempotency.claimTimeoutRaw)} 非法：必须是 60-3600 之间的整数`,
    );
  }
  if (env.idempotency.keyMaxLengthInvalid) {
    problems.push(
      `IDEMPOTENCY_KEY_MAX_LENGTH=${JSON.stringify(env.idempotency.keyMaxLengthRaw)} 非法：必须是 32-255 之间的整数`,
    );
  }
  if (env.review.alertPendingInvalid) {
    problems.push("REVIEW_ALERT_PENDING_THRESHOLD 必须是 1-100000 之间的整数");
  }
  if (env.review.alertMaxWaitInvalid) {
    problems.push("REVIEW_ALERT_MAX_WAIT_HOURS 必须是 1-720 之间的整数");
  }

  return problems;
}

export function assertConfig(): string[] {
  const problems: string[] = [];
  const isProd = env.nodeEnv === "production";
  const isHttps = env.publicOrigin.startsWith("https://");

  if (env.storage.driver === "s3") {
    if (!env.storage.s3.bucket) problems.push("STORAGE_DRIVER=s3 时 S3_BUCKET 必填");
    if (!env.storage.s3.accessKey || !env.storage.s3.secretKey) problems.push("STORAGE_DRIVER=s3 时必须配置 S3_ACCESS_KEY / S3_SECRET_KEY");
  }
  if (!env.gateway.mock && !env.gateway.apiKey && !env.channels.keySecret) {
    problems.push("上游未配置：请设置 NEW_API_KEY（legacy 单网关）或 LIHUO_CHANNEL_KEY_SECRET + 渠道（多渠道）");
  }

  if (!isProd) return problems;

  /* ---------------- 生产环境硬性约束 ---------------- */
  if (!isHttps) problems.push("生产环境 LIHUO_PUBLIC_ORIGIN 必须是 https:// 地址");
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") problems.push("生产环境必须验证出站 TLS 证书");
  if (DEFAULT_MIN_VERSION === "TLSv1" || DEFAULT_MIN_VERSION === "TLSv1.1") problems.push("生产环境出站 TLS 必须使用 TLS 1.2 或更高版本");
  if (!env.csrf.enforce) problems.push("生产环境必须启用 CSRF 校验");
  if (!env.cookieSecure) problems.push("生产环境必须设置 LIHUO_COOKIE_SECURE=true");
  if (env.cookieSameSite === "none" && !env.cookieSecure) problems.push("SameSite=None 必须同时启用 Secure");
  if (env.publicOrigin.includes("localhost") || env.publicOrigin.includes("127.0.0.1")) {
    problems.push("生产环境 LIHUO_PUBLIC_ORIGIN 不能是 localhost/127.0.0.1");
  }

  if (env.payment.driver === "mock") {
    problems.push("生产环境禁止 PAYMENT_DRIVER=mock，请使用 manual（人工确认）或接入真实支付");
  }
  if (env.gateway.mock) {
    problems.push("生产环境禁止 LIHUO_MOCK_GATEWAY=true，会把真实调用替换成假数据");
  }
  if (env.mail.driver === "console") {
    problems.push("生产环境禁止 MAIL_DRIVER=console，会把手里的重置链接写进日志，请配置 webhook 邮件服务");
  }
  if (env.mail.driver === "webhook" && !env.mail.webhookUrl) problems.push("MAIL_DRIVER=webhook 但 MAIL_WEBHOOK_URL 为空");

  // 密钥：禁止默认值、示例值与过短值
  const weakSecrets = new Set(["dev-only-secret", "docker-local-secret-change-me", "change-me", "secret", "lihuo", ""]);
  const secret = env.storage.secret;
  if (weakSecrets.has(secret) || secret.length < 32) {
    problems.push("生产环境 STORAGE_SECRET 必须是至少 32 位的随机字符串（不能使用默认值/示例值）");
  }
  if (env.adminPassword) {
    const weakPasswords = new Set(["admin", "123456", "password", "lihuo", "changeme"]);
    if (env.adminPassword.length < 12 || weakPasswords.has(env.adminPassword.toLowerCase())) {
      problems.push("LIHUO_ADMIN_PASSWORD 过短或过于常见（至少 12 位且不是常见口令）");
    }
  }
  if (env.allowRegister && (!env.inviteCode || env.inviteCode.length < 6)) {
    problems.push("开放注册时 LIHUO_INVITE_CODE 至少 6 位");
  }

  if (!env.gateway.mock && env.gateway.apiKey) {
    if (!env.gateway.baseUrl.startsWith("https://")) {
      problems.push("生产环境上游网关必须是 https://");
    }
  }

  // 渠道密钥加密的主密钥：生产必须显式配置，且不能是弱值
  if (!env.channels.keySecret) {
    problems.push("生产环境必须配置 LIHUO_CHANNEL_KEY_SECRET（渠道 API Key 加密主密钥，至少 32 位随机字符串）");
  } else {
    const secret = env.channels.keySecret;
    if (weakSecrets.has(secret) || secret.length < 32) {
      problems.push("LIHUO_CHANNEL_KEY_SECRET 必须是至少 32 位的随机字符串（不能使用默认值/示例值）");
    }
  }
  if (env.channels.allowInsecure) {
    problems.push("生产环境禁止 LIHUO_CHANNEL_ALLOW_INSECURE=true，渠道 Base URL 必须使用 https");
  }
  if (env.channels.allowMock) {
    problems.push("生产环境禁止 LIHUO_CHANNEL_ALLOW_MOCK=true，mock 渠道仅供本地测试");
  }

  // BYOK：独立主密钥，且必须与渠道主密钥分离
  if (!env.byok.keySecret) {
    problems.push("生产环境必须配置 LIHUO_BYOK_KEY_SECRET（用户密钥加密主密钥，至少 32 位随机字符串）");
  } else {
    if (weakSecrets.has(env.byok.keySecret) || env.byok.keySecret.length < 32) {
      problems.push("LIHUO_BYOK_KEY_SECRET 必须是至少 32 位的随机字符串（不能使用默认值/示例值）");
    }
    if (env.channels.keySecret && env.byok.keySecret === env.channels.keySecret) {
      problems.push("LIHUO_BYOK_KEY_SECRET 不能与 LIHUO_CHANNEL_KEY_SECRET 相同（用户密钥与平台渠道密钥必须隔离）");
    }
  }
  if (env.byok.allowMock) {
    problems.push("生产环境禁止 LIHUO_BYOK_ALLOW_MOCK=true，mock Provider 仅供本地测试");
  }

  // BYOK 资源配额：生产多实例必须 Redis；memory 仅允许单实例开发/测试
  if (env.byokQuota.driver === "memory" && isProd) {
    problems.push("生产环境禁止 LIHUO_BYOK_QUOTA_DRIVER=memory，请使用 redis 并配置 LIHUO_REDIS_URL");
  }
  if (env.byokQuota.driver === "redis" && !env.byokQuota.redisUrl) {
    problems.push("LIHUO_BYOK_QUOTA_DRIVER=redis 时必须配置 LIHUO_REDIS_URL");
  }
  if (env.byokQuota.instanceCount > 1 && env.byokQuota.driver !== "redis") {
    problems.push("LIHUO_INSTANCE_COUNT>1 时 BYOK 配额必须使用 Redis，不能依赖进程内计数");
  }
  if (env.byokQuota.dayTimezone.toUpperCase() !== "UTC") {
    problems.push("当前版本 BYOK 配额日切仅支持 UTC（LIHUO_BYOK_QUOTA_DAY_TZ=UTC）");
  }

  // CORS：生产只允许 https 前端来源
  const origins = (process.env.LIHUO_CORS_ORIGINS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  for (const origin of origins) {
    if (!origin.startsWith("https://")) problems.push(`LIHUO_CORS_ORIGINS 含非 https 来源：${origin}`);
  }

  if (env.logLevel === "debug") problems.push("生产环境不建议 LIHUO_LOG_LEVEL=debug（可能记录过多请求细节）");

  // 可信代理：生产必须显式声明；禁止通配，条目必须是 IP/CIDR
  if (!env.trustProxyConfigured) {
    problems.push("生产环境必须显式设置 LIHUO_TRUST_PROXY（反代网段如 172.28.5.0/24；直连部署填 none）");
  }
  for (const entry of env.trustProxy) {
    if (isWildcardProxy(entry)) problems.push(`LIHUO_TRUST_PROXY 不能使用通配：${entry}`);
    else if (!isProxyEntry(entry)) problems.push(`LIHUO_TRUST_PROXY 含无法识别的条目：${entry}`);
  }
  return problems;
}
