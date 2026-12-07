const num = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const config = {
  host: process.env.HOST ?? "127.0.0.1",
  port: num(process.env.PORT, 8787),
  logLevel: process.env.LOG_LEVEL ?? "info",

  capyBaseUrl: (process.env.CAPY_BASE_URL ?? "https://api.capy.ai/api/v1").replace(/\/+$/, ""),
  capyApiKey: process.env.CAPY_API_KEY ?? "",
  proxyApiKey: process.env.PROXY_API_KEY ?? "",

  projectId: process.env.CAPY_PROJECT_ID ?? "",
  defaultModel: process.env.CAPY_DEFAULT_MODEL ?? "",
  machineSize: process.env.CAPY_MACHINE_SIZE ?? "",
  defaultDelivery: process.env.CAPY_DELIVERY ?? "queue",

  timeoutMs: num(process.env.CAPY_TIMEOUT_MS, 300_000),
  startGraceMs: num(process.env.CAPY_START_GRACE_MS, 30_000),

  deviceId: process.env.CAPY_DEVICE_ID ?? "",
  deviceRoot: process.env.CAPY_DEVICE_ROOT ?? "",
  deviceKind: process.env.CAPY_DEVICE_KIND ?? "",

  accountsFile: process.env.ACCOUNTS_FILE ?? "",
  adminPassword: process.env.ADMIN_PASSWORD ?? "",
  allowPublicKeyless: process.env.CAPYBARA_ALLOW_PUBLIC_KEYLESS === "true",

  maxSessions: num(process.env.CAPY_MAX_SESSIONS, 200),
  sessionTtlMs: num(process.env.CAPY_SESSION_TTL_MS, 6 * 60 * 60 * 1000),
};
