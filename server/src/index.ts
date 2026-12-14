import { notifyCoachesAboutBirthdays } from "./lib/club.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import jwt from "@fastify/jwt";
import fastifyStatic from "@fastify/static";
import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import { ZodError } from "zod";

import { authRoutes } from "./routes/auth.js";
import { storyLinkRoutes } from "./lib/story-links.js";
import { resultsRoutes } from "./routes/results.js";
import { adminRoutes } from "./routes/admin.js";
import { athleteRoutes } from "./routes/athlete.js";
import { handleTelegramUpdate } from "./lib/telegram-commands.js";
import { registerTelegramCommands, registerTelegramWebhook, telegramWebhookSecret } from "./lib/telegram.js";
import { trainerRoutes } from "./routes/trainer.js";
import { config } from "./config.js";
import { flushLabDeletions } from "./lib/lab-files.js";
import { ensureSchema, pool } from "./lib/db.js";
import { analyzeStaleWorkouts } from "./lib/workout-analysis.js";
import { addStravaEvent } from "./lib/strava-events.js";
import { getAvatarUploadsRoot } from "./lib/avatar-storage.js";
import { requestRateLimitOptions } from "./lib/request-rate-limit.js";
import { refreshIntervalsHrZones } from "./lib/hr-zones.js";
import { forceDueIntervalsAthletes, syncDueIntervalsAthletes } from "./lib/intervals.js";
import { getForceIntervalMinutes } from "./lib/app-settings.js";
import {
  enqueueMonthlyTelegramReports,
  enqueueWeeklyTelegramReports,
  processPendingTelegramNotifications
} from "./lib/telegram-notifications.js";

declare module "fastify" {
  interface FastifyInstance {
    pg: typeof pool;
  }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// trustProxy: приложение стоит за Caddy, реальный IP клиента приходит в X-Forwarded-For
// bodyLimit 8 МБ: аватар шлётся как data URL в JSON; клиент пережимает в
// маленький JPEG, но лимит с запасом, чтобы не ловить 413 на крупных исходниках
const app = Fastify({ logger: true, trustProxy: true, bodyLimit: 8 * 1024 * 1024 });
app.decorate("pg", pool);

// --- CORS: в production разрешаем только свои домены ---
await app.register(cors, {
  origin:
    config.NODE_ENV === "production"
      ? ["https://runrehab.ru", "https://www.runrehab.ru"]
      : true,
  credentials: true
});

await app.register(cookie);
await app.register(jwt, {
  secret: config.JWT_SECRET,
  cookie: {
    cookieName: "runrehab_token",
    signed: false
  }
});

// --- Rate limiting ---
await app.register(rateLimit, requestRateLimitOptions);

// --- Глобальный error handler ---
app.setErrorHandler((error: any, request, reply) => {
  // Ошибки валидации: схемы Fastify (error.validation) и .parse() Zod в хендлерах
  if (error.validation) {
    return reply.code(400).send({ message: "Ошибка валидации", details: error.validation });
  }
  if (error instanceof ZodError) {
    return reply.code(400).send({ message: "Ошибка валидации", details: error.issues });
  }
  // Postgres не смог привести параметр к типу колонки: /workouts/abc → Number("abc") = NaN
  if (error.code === "22P02" || error.code === "22003") {
    return reply.code(400).send({ message: "Некорректный параметр запроса" });
  }
  // JWT-ошибки (неверный / истёкший токен)
  const jwtErrorCodes = new Set([
    "FST_JWT_NO_AUTHORIZATION_IN_COOKIE",
    "FST_JWT_AUTHORIZATION_TOKEN_EXPIRED",
    "FST_JWT_AUTHORIZATION_TOKEN_INVALID"
  ]);
  if (jwtErrorCodes.has(error.code)) {
    return reply.code(401).send({ message: "Не авторизован" });
  }
  // Ошибки доступа (requireRole)
  if (error.message === "FORBIDDEN") {
    return reply.code(403).send({ message: "Нет доступа" });
  }
  // Ошибки с клиентским кодом (например 429 от rate-limit) отдаем как есть
  if (typeof error.statusCode === "number" && error.statusCode >= 400 && error.statusCode < 500) {
    return reply.code(error.statusCode).send({ message: error.message });
  }
  // Всё остальное
  request.log.error({ err: error, url: request.url }, "unhandled error");
  return reply.code(500).send({ message: "Внутренняя ошибка сервера" });
});

await ensureSchema();
// При обновлении пересчитать только исправленные пробежки со старой нагрузкой.
void analyzeStaleWorkouts(null, true).catch((error) =>
  app.log.error({ err: error }, "corrected workout analysis failed")
);
const cleanupLabs = () => flushLabDeletions().catch((error) => app.log.error(error, "lab cleanup failed"));
void cleanupLabs();
setInterval(cleanupLabs, 5 * 60_000).unref();

// файлы анализов приходят телом запроса как есть (фото или PDF)
app.addContentTypeParser(
  ["application/pdf", "image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"],
  { parseAs: "buffer", bodyLimit: 11 * 1024 * 1024 },
  (_request, body, done) => done(null, body)
);

await app.register(authRoutes);
await app.register(storyLinkRoutes);
await app.register(resultsRoutes);
await app.register(adminRoutes);
await app.register(athleteRoutes);
await app.register(trainerRoutes);

const publicDir = path.join(__dirname, "public");
const avatarUploadsRoot = getAvatarUploadsRoot();
fs.mkdirSync(avatarUploadsRoot, { recursive: true });

// --- Кэш index.html: читаем один раз при старте, а не на каждый запрос ---
const indexHtml = fs.existsSync(publicDir)
  ? fs.readFileSync(path.join(publicDir, "index.html"), "utf8")
  : null;

if (indexHtml) {
  await app.register(fastifyStatic, {
    root: publicDir,
    prefix: "/",
    setHeaders(response, file) {
      if (path.basename(file) === "index.html") response.header("Cache-Control", "no-cache");
    }
  });
}

fs.mkdirSync(path.join(avatarUploadsRoot, "avatars"), { recursive: true });
// публично — только аватары; файлы анализов (uploads/labs) отдаются по подписанной ссылке
await app.register(fastifyStatic, {
  root: path.join(avatarUploadsRoot, "avatars"),
  prefix: "/uploads/avatars/",
  decorateReply: false
});


// --- Healthcheck с проверкой БД ---
app.get("/api/health", async (_request, reply) => {
  try {
    await pool.query("SELECT 1");
    return { ok: true };
  } catch {
    return reply.code(503).send({ ok: false, message: "Database unavailable" });
  }
});

// Вебхук Telegram: секрет в пути + заголовок; отвечаем 200 сразу, работаем в фоне
app.post("/api/telegram/webhook/:secret", async (request, reply) => {
  const { secret } = request.params as { secret: string };
  const headerSecret = request.headers["x-telegram-bot-api-secret-token"];
  const expected = telegramWebhookSecret();
  if (!expected || secret !== expected || headerSecret !== expected) {
    return reply.code(403).send({ ok: false });
  }
  void handleTelegramUpdate(request.body as Parameters<typeof handleTelegramUpdate>[0], app.log).catch(
    (error) => app.log.error({ err: error }, "telegram update handling failed")
  );
  return { ok: true };
});

if (indexHtml) {
  app.setNotFoundHandler(async (request, reply) => {
    const url = request.raw.url ?? "";
    if (url.startsWith("/api/")) {
      return reply.code(404).send({ message: "Not found" });
    }
    if (url.startsWith("/assets/")) {
      return reply.header("Cache-Control", "no-store").code(404).send({ message: "Not found" });
    }
    return reply.header("Cache-Control", "no-cache").type("text/html").send(indexHtml);
  });
}

await app.listen({
  port: config.PORT,
  host: "0.0.0.0"
});

// Регистрируем вебхук Telegram (кнопка «Форсировать всех») + меню команд
void registerTelegramWebhook()
  .then(() => app.log.info("telegram webhook registered"))
  .catch((error) => app.log.error({ err: error }, "telegram webhook registration failed"));
void registerTelegramCommands().catch((error) =>
  app.log.error({ err: error }, "telegram commands registration failed")
);

// --- Graceful shutdown ---
const shutdown = async () => {
  app.log.info("Shutting down...");
  try {
    await app.close();
    await pool.end();
  } finally {
    process.exit(0);
  }
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

// --- Фоновая синхронизация intervals.icu ---
const syncIntervalMs = config.STRAVA_SYNC_INTERVAL_MINUTES * 60 * 1000;
app.log.info(
  { intervalMinutes: config.STRAVA_SYNC_INTERVAL_MINUTES },
  "sync cron scheduler started"
);
addStravaEvent({
  source: "system",
  level: "info",
  message: "sync cron scheduler started",
  details: { intervalMinutes: config.STRAVA_SYNC_INTERVAL_MINUTES }
});
const runSyncTick = () => {
  void syncDueIntervalsAthletes(app.log).catch((error) => {
    app.log.error({ err: error }, "intervals cron tick failed");
  });
  // личные пульсовые зоны из intervals.icu — раз в сутки на спортсмена
  void refreshIntervalsHrZones().catch((error) => app.log.error({ err: error }, "hr zones refresh failed"));
};
setInterval(runSyncTick, syncIntervalMs);
// немедленный первый тик после старта (setInterval иначе ждёт полный интервал —
// после каждого деплоя/рестарта синк простаивал бы 15 минут)
runSyncTick();

// Форс-подтяжка из COROS: логинимся на intervals.icu за атлетов с сохранённым
// логином-паролем (обычный синк потом импортирует свежее). Интервал меняется в
// админке на лету — самоперепланирующийся таймер перечитывает его каждый тик.
app.log.info("intervals force-refresh scheduler started");
async function scheduleForceRefresh() {
  let minutes = config.INTERVALS_FORCE_INTERVAL_MINUTES;
  try {
    minutes = await getForceIntervalMinutes();
  } catch (error) {
    app.log.error({ err: error }, "intervals force interval read failed");
  }
  setTimeout(() => {
    void forceDueIntervalsAthletes(app.log)
      .catch((error) => app.log.error({ err: error }, "intervals force-refresh tick failed"))
      .finally(() => {
        void scheduleForceRefresh();
      });
  }, minutes * 60 * 1000);
}
void scheduleForceRefresh();

const telegramIntervalMs = 30 * 1000;
app.log.info({ intervalMs: telegramIntervalMs }, "telegram notification worker started");
addStravaEvent({
  source: "system",
  level: "info",
  message: "telegram notification worker started",
  details: { intervalMs: telegramIntervalMs }
});
setInterval(() => {
  void enqueueWeeklyTelegramReports(new Date(), app.log)
    .then(() => enqueueMonthlyTelegramReports(new Date(), app.log))
    .then(() => processPendingTelegramNotifications(app.log))
    .then(() => notifyCoachesAboutBirthdays())
    .catch((error) => {
      app.log.error({ err: error }, "telegram notification worker tick failed");
    });
}, telegramIntervalMs);
void enqueueWeeklyTelegramReports(new Date(), app.log)
  .then(() => enqueueMonthlyTelegramReports(new Date(), app.log))
  .then(() => processPendingTelegramNotifications(app.log))
  .catch((error) => {
    app.log.error({ err: error }, "telegram notification worker tick failed");
  });
