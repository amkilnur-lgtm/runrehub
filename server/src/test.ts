import { zoneShares, workoutZoneShares } from "./lib/zone-shares.js";
import assert from "node:assert/strict";
import { mock } from "node:test";
import cookie from "@fastify/cookie";
import jwt from "@fastify/jwt";
import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import { requestRateLimitOptions } from "./lib/request-rate-limit.js";

process.env.NODE_ENV ??= "development";
process.env.APP_URL ??= "http://localhost:3000";
process.env.JWT_SECRET ??= "test-secret-123";
process.env.ADMIN_PASSWORD ??= "test-password";
process.env.DATABASE_URL ??= "postgres://runrehab:runrehab@localhost:5432/runrehab";
process.env.STRAVA_TOKEN_ENCRYPTION_KEY ??= "test-encryption-key-1234567890";

const paginationModule = await import("./lib/pagination.js");
const stravaModule = await import("./lib/strava.js");
const intervalsModule = await import("./lib/intervals.js");
const analysisModule = await import("./lib/workout-analysis.js");
const gpsFixModule = await import("./lib/workout-gps-fix.js");
const intervalsDetectorModule = await import("./lib/workout-intervals.js");
const dbModule = await import("./lib/db.js");
const authModule = await import("./lib/auth.js");
const cardsModule = await import("./lib/report-cards.js");
const athleteMonthModule = await import("./lib/athlete-month.js");
const telegramModule = await import("./lib/telegram.js");
const telegramCommandsModule = await import("./lib/telegram-commands.js");
const { config } = await import("./config.js");
const telegramNotificationsModule = await import("./lib/telegram-notifications.js");
const telegramAuthModule = await import("./lib/telegram-auth.js");
const { reviewStartDate } = await import("./lib/review-queue.js");
const weeklyVolumeModule = await import("./lib/weekly-volume.js");
const raceResultsModule = await import("./lib/race-results.js");
const fitnessModule = await import("./lib/fitness.js");
const paceZonesModule = await import("./lib/pace-zones.js");
const { createHmac } = await import("node:crypto");

// initData, подписанная так же, как это делает Telegram для Mini App
function signTelegramInitData(fields: Record<string, string>, botToken: string) {
  const dataCheckString = Object.entries(fields)
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", secret).update(dataCheckString).digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}

async function runTest(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}`);
    throw error;
  }
}

await runTest("Review includes today and two previous club dates across midnight, Monday and New Year", () => {
  assert.equal(reviewStartDate(new Date("2026-12-13T18:59:59.999Z")), "2026-12-11");
  assert.equal(reviewStartDate(new Date("2026-12-13T19:00:00Z")), "2026-12-12");
  assert.equal(reviewStartDate(new Date("2026-12-31T19:00:00Z")), "2026-12-30");
  assert.equal(reviewStartDate(new Date("2024-03-01T19:00:00Z")), "2024-02-29");
});

await runTest("workout reads have their own per-user budget and keep IP limits for anonymous requests and login", async () => {
  const app = Fastify();
  await app.register(cookie);
  await app.register(jwt, {
    secret: "test-secret",
    cookie: { cookieName: "runrehab_token", signed: false }
  });
  await app.register(rateLimit, requestRateLimitOptions);
  app.get("/assets/*", async () => "asset");
  app.get("/api/trainer/workouts/:id", async (request) => {
    await request.jwtVerify();
    return { ok: true };
  });
  app.get("/api/athlete/workouts/:id", async (request) => {
    await request.jwtVerify();
    return { ok: true };
  });
  app.post("/api/auth/login", { config: { rateLimit: { max: 5 } } }, async () => "login");

  const asUser = (id: number) => ({
    runrehab_token: app.jwt.sign({
      id, username: `user-${id}`, fullName: "Test user", avatarUrl: null,
      role: id === 1 ? "trainer" : "athlete", coachId: null
    })
  });
  try {
    for (let i = 0; i < 110; i++) {
      assert.equal((await app.inject(`/assets/app-${i}.js`)).statusCode, 200);
    }
    for (let i = 0; i < 100; i++) {
      assert.equal((await app.inject({
        url: `/api/trainer/workouts/${i}`, cookies: asUser(1)
      })).statusCode, 200);
    }
    assert.equal((await app.inject({
      url: "/api/trainer/workouts/101", cookies: asUser(1)
    })).statusCode, 429);
    assert.equal((await app.inject({
      url: "/api/athlete/workouts/101", cookies: asUser(2)
    })).statusCode, 200);
    for (let i = 0; i < 100; i++) {
      assert.equal((await app.inject({
        url: "/api/trainer/workouts/1", cookies: { runrehab_token: `invalid-${i}` }
      })).statusCode, 401);
    }
    assert.equal((await app.inject("/api/trainer/workouts/1")).statusCode, 429);
    for (let i = 0; i < 5; i++) {
      assert.equal((await app.inject({
        method: "POST", url: "/api/auth/login", cookies: asUser(i + 1)
      })).statusCode, 200);
    }
    assert.equal((await app.inject({ method: "POST", url: "/api/auth/login" })).statusCode, 429);
  } finally {
    await app.close();
  }
});

await runTest("hasPartialCursor detects incomplete cursor payloads", () => {
  assert.equal(paginationModule.hasPartialCursor({ beforeDate: "2026-03-20T10:00:00.000Z" }), true);
  assert.equal(paginationModule.hasPartialCursor({ beforeId: 42 }), true);
  assert.equal(
    paginationModule.hasPartialCursor({
      beforeDate: "2026-03-20T10:00:00.000Z",
      beforeId: 42
    }),
    false
  );
  assert.equal(paginationModule.hasPartialCursor({}), false);
});

await runTest("buildNextCursor returns stable cursor from the last item in a full page", () => {
  const rows = [
    { id: 8, start_date: "2026-03-20T10:05:00.000Z" },
    { id: 7, start_date: "2026-03-20T10:05:00.000Z" }
  ];

  assert.deepEqual(paginationModule.buildNextCursor(rows, 2), {
    beforeDate: "2026-03-20T10:05:00.000Z",
    beforeId: 7
  });
});

await runTest("buildNextCursor returns null for incomplete pages", () => {
  const rows = [{ id: 1, start_date: "2026-03-20T10:05:00.000Z" }];
  assert.equal(paginationModule.buildNextCursor(rows, 2), null);
});

await runTest("encryptToken/decryptToken round-trip encrypted values", () => {
  const encrypted = stravaModule.encryptToken("refresh-token-value");

  assert.notEqual(encrypted, "refresh-token-value");
  assert.match(encrypted, /^enc:v1:/);
  assert.equal(stravaModule.decryptToken(encrypted), "refresh-token-value");
});

await runTest("decryptToken keeps legacy plaintext tokens readable", () => {
  assert.equal(stravaModule.decryptToken("legacy-plain-token"), "legacy-plain-token");
});

await runTest("syncIntervalsLatestActivities returns already_running when advisory lock is busy", async () => {
  let released = 0;
  const lockClient = {
    query: async (sql: string) => {
      if (sql.includes("pg_try_advisory_lock")) {
        return { rows: [{ locked: false }] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    release: () => {
      released += 1;
    }
  };
  const connectMock = mock.method(dbModule.pool, "connect", async () => lockClient);

  try {
    const result = await intervalsModule.syncIntervalsLatestActivities(77);
    assert.deepEqual(result, { synced: false, reason: "already_running" });
    assert.equal(released, 1);
  } finally {
    connectMock.mock.restore();
  }
});

await runTest("buildTrimPreview keeps only the requested distance range", () => {
  // 6 км ровным темпом 5:00/км (300 с/км), точки каждые 100 м / 30 с
  const distance: number[] = [];
  const time: number[] = [];
  const heartrate: number[] = [];
  for (let i = 0; i <= 60; i += 1) {
    distance.push(i * 100);
    time.push(i * 30);
    heartrate.push(i <= 40 ? 140 : 180); // хвост с высоким пульсом уйдёт под обрезку
  }
  const workout = {
    distance_meters: 6000,
    moving_time_seconds: 1800,
    elapsed_time_seconds: 1800,
    elevation_gain: 0,
    average_speed: 6000 / 1800,
    average_heartrate: null,
    max_heartrate: null
  };
  const streams = {
    distance,
    time,
    heartrate,
    cadence: [],
    altitude: [],
    velocity_smooth: [],
    latlng: [] as [number, number][]
  };

  // круги атлета по 2 км (не километровые) — должны пережить обрезку, а не стать сплитами
  const laps = [
    { id: 1, name: "Разминка", distance_meters: 2000, elapsed_time_seconds: 600, average_speed: null, average_heartrate: null, elevation_gain: null, start_index: 0, end_index: 20 },
    { id: 2, name: "Работа", distance_meters: 2000, elapsed_time_seconds: 600, average_speed: null, average_heartrate: null, elevation_gain: null, start_index: 20, end_index: 40 },
    { id: 3, name: "Заминка", distance_meters: 2000, elapsed_time_seconds: 600, average_speed: null, average_heartrate: null, elevation_gain: null, start_index: 40, end_index: 60 }
  ];

  const preview = gpsFixModule.buildTrimPreview(workout, laps as any, streams as any, 0, 4000);
  assert.ok(preview, "preview should be built");
  assert.equal(Math.round(preview!.correctedWorkout.distance_meters), 4000);
  assert.equal(preview!.correctedWorkout.moving_time_seconds, 1200);
  assert.equal(preview!.correctedWorkout.max_heartrate, 140);
  // сохранены первые два круга атлета (третий за границей обрезки), а не 4 км-сплита
  assert.equal(preview!.correctedLaps.length, 2);
  assert.equal(preview!.correctedLaps[0]!.name, "Разминка");
  assert.equal(preview!.correctedLaps[1]!.name, "Работа");
  assert.equal(preview!.metadata.split_strategy, "stream");
  assert.equal(preview!.metadata.trim_end_meters, 4000);

  // без кругов с индексами — фолбэк на километровые сплиты
  const noLaps = gpsFixModule.buildTrimPreview(workout, [] as any, streams as any, 0, 4000);
  assert.equal(noLaps!.correctedLaps.length, 4);

  // обрезка начала: остаётся [2 км, 6 км], дистанция и время с нуля
  const tail = gpsFixModule.buildTrimPreview(workout, laps as any, streams as any, 2000, 6000);
  assert.ok(tail, "tail preview should be built");
  assert.equal(Math.round(tail!.correctedWorkout.distance_meters), 4000);
  assert.equal(tail!.correctedStreams.distance[0], 0);
  assert.equal(tail!.correctedStreams.time[0], 0);

  // без реального среза превью не строится
  assert.equal(gpsFixModule.buildTrimPreview(workout, laps as any, streams as any, 0, 6000), null);
  // слишком короткий остаток — тоже
  assert.equal(gpsFixModule.buildTrimPreview(workout, laps as any, streams as any, 0, 100), null);
});

await runTest("computeHrTrainingLoad weights minutes by Edwards zones", () => {
  // 30 минут: 10 мин @120 (60% от 200 = зона 2), 20 мин @170 (85% = зона 4)
  const time: number[] = [];
  const hr: number[] = [];
  for (let i = 0; i <= 1800; i += 10) {
    time.push(i);
    hr.push(i <= 600 ? 120 : 170);
  }
  const load = analysisModule.computeHrTrainingLoad(
    { heartrate_stream: hr, time_stream: time, average_heartrate: null, moving_time_seconds: 1800 } as any,
    200
  );
  // ~10*2 + ~20*4 = ~100
  if (load === null || Math.abs(load - 100) > 3) {
    throw new Error(`unexpected load: ${load}`);
  }

  // фолбэк по среднему пульсу: 60 минут @150 (75% = зона 3) = 180
  const fallback = analysisModule.computeHrTrainingLoad(
    { heartrate_stream: null, time_stream: null, average_heartrate: 150, moving_time_seconds: 3600 } as any,
    200
  );
  assert.equal(fallback, 180);
});

await runTest("weekly telegram report week start switches after Sunday 22:00 UTC+5", () => {
  const beforeSend = telegramNotificationsModule.getLatestEligibleWeeklyReportWeekStart(
    new Date("2026-04-12T16:59:00.000Z")
  );
  const afterSend = telegramNotificationsModule.getLatestEligibleWeeklyReportWeekStart(
    new Date("2026-04-12T17:01:00.000Z")
  );

  assert.equal(beforeSend.toISOString(), "2026-03-29T19:00:00.000Z");
  assert.equal(afterSend.toISOString(), "2026-04-05T19:00:00.000Z");
});

await runTest("monthly telegram report month start switches after first day 09:00 UTC+5", () => {
  const beforeSend = telegramNotificationsModule.getLatestEligibleMonthlyReportMonthStart(
    new Date("2026-05-01T03:59:00.000Z")
  );
  const afterSend = telegramNotificationsModule.getLatestEligibleMonthlyReportMonthStart(
    new Date("2026-05-01T04:01:00.000Z")
  );

  assert.equal(beforeSend.toISOString(), "2026-02-28T19:00:00.000Z");
  assert.equal(afterSend.toISOString(), "2026-03-31T19:00:00.000Z");
});

await runTest("personal zones use inclusive bounds, skip pauses and round to 100%", () => {
  const bounds = [135, 145, 155, 165];
  const hr = Array.from({ length: 32 }, (_, i) => [135, 145, 155, 165, 166][i % 5]);
  const time = hr.map((_, i) => i * 2 + (i > 30 ? 90 : 0));
  const result = workoutZoneShares(hr, time, bounds);
  assert.deepEqual(result?.map(z => z.percent), [20, 20, 20, 20, 20]);
  assert.deepEqual(result?.map(z => z.label), ["до 135", "136–145", "146–155", "156–165", "166+"]);
  assert.equal(zoneShares([1, 2, 0, 3, 0], bounds), null);
  assert.equal(zoneShares([31, 31, 31, 0, 0], bounds)?.reduce((n, z) => n + z.percent, 0), 100);
});

await runTest("weekly telegram report formatter accepts Date weekStart", () => {
  const message = telegramModule.formatTelegramWeeklyReportMessage({
    athleteName: "Тестовый спортсмен",
    weekStart: new Date("2026-03-30T00:00:00.000Z"),
    totalDistanceMeters: 42195,
    totalMovingTimeSeconds: 13500,
    totalElevationGain: 420,
    averageSpeed: 3.1255555556,
    averageHeartrate: 149.4,
    workoutCount: 4,
    zonePercentages: zoneShares([60, 120, 100, 80, 40], [144, 152, 161, 169])
  });

  assert.match(message, /31 марта|30 марта/);
  assert.match(message, /5 апреля/);
  assert.match(message, /Тестовый спортсмен/);
});

await runTest("weekly report builder tolerates Date reportWeekStart input shape", () => {
  const dateValue = new Date("2026-03-30T00:00:00.000Z");
  const normalized = dateValue.toISOString().slice(0, 10);
  assert.equal(normalized, "2026-03-30");
});

await runTest("monthly telegram report formatter accepts Date monthStart", () => {
  const message = telegramModule.formatTelegramMonthlyReportMessage({
    athleteName: "Test athlete",
    monthStart: new Date("2026-04-01T00:00:00.000Z"),
    totalDistanceMeters: 120000,
    totalMovingTimeSeconds: 36000,
    totalElevationGain: 900,
    averageSpeed: 3.3333333333,
    averageHeartrate: 142.2,
    workoutCount: 12,
    zonePercentages: zoneShares([60, 120, 100, 80, 40], [144, 152, 161, 169])
  });

  assert.match(message, /Test athlete/);
  assert.match(message, /2026/);
  assert.match(message, /120.00/);
});

// Фикстуры кругов — реальные тренировки с прода (см. detectWorkoutIntervals).
// #58206 u5 2026-07-28 10.7км, average_speed=3.973
const LAPS_58206 = [
  { id: 684909, distance_meters: 1005, elapsed_time_seconds: 321, average_speed: 3.1308, average_heartrate: 111, start_index: 0, end_index: 321 },
  { id: 684910, distance_meters: 1012.5, elapsed_time_seconds: 310, average_speed: 3.2661, average_heartrate: 117, start_index: 321, end_index: 631 },
  { id: 684911, distance_meters: 1004.5, elapsed_time_seconds: 252, average_speed: 3.9861, average_heartrate: 132, start_index: 631, end_index: 883 },
  { id: 684912, distance_meters: 276, elapsed_time_seconds: 1695, average_speed: 0.1628, average_heartrate: 119, start_index: 883, end_index: 988 },
  { id: 684913, distance_meters: 1002, elapsed_time_seconds: 201, average_speed: 4.9851, average_heartrate: 147, start_index: 988, end_index: 1189 },
  { id: 684914, distance_meters: 999, elapsed_time_seconds: 405, average_speed: 5.0711, average_heartrate: 157, start_index: 1189, end_index: 1387 },
  { id: 684915, distance_meters: 989, elapsed_time_seconds: 395, average_speed: 4.945, average_heartrate: 160, start_index: 1387, end_index: 1588 },
  { id: 684916, distance_meters: 414, elapsed_time_seconds: 276, average_speed: 5.5946, average_heartrate: 144, start_index: 1588, end_index: 1663 },
  { id: 684917, distance_meters: 390, elapsed_time_seconds: 193, average_speed: 5.4167, average_heartrate: 146, start_index: 1663, end_index: 1736 },
  { id: 684918, distance_meters: 408, elapsed_time_seconds: 197, average_speed: 5.3684, average_heartrate: 147, start_index: 1736, end_index: 1813 },
  { id: 684919, distance_meters: 390, elapsed_time_seconds: 196, average_speed: 5.2703, average_heartrate: 147, start_index: 1813, end_index: 1888 },
  { id: 684920, distance_meters: 399, elapsed_time_seconds: 195, average_speed: 5.32, average_heartrate: 145, start_index: 1888, end_index: 1964 },
  { id: 684921, distance_meters: 1004, elapsed_time_seconds: 497, average_speed: 3.9528, average_heartrate: 143, start_index: 1964, end_index: 2219 },
  { id: 684922, distance_meters: 1416.54, elapsed_time_seconds: 687, average_speed: 2.9822, average_heartrate: 119, start_index: 2219, end_index: 2696 }
];

// #2832 u5 2026-04-01 13.4км, average_speed=3.829
const LAPS_2832 = [
  { id: 64389, distance_meters: 1188.71, elapsed_time_seconds: 246, average_speed: 4.83, average_heartrate: 158, start_index: 0, end_index: 222 },
  { id: 64390, distance_meters: 421.28, elapsed_time_seconds: 164, average_speed: 2.57, average_heartrate: 136, start_index: 223, end_index: 387 },
  { id: 64391, distance_meters: 1192.63, elapsed_time_seconds: 243, average_speed: 4.91, average_heartrate: 162, start_index: 388, end_index: 631 },
  { id: 64392, distance_meters: 409.59, elapsed_time_seconds: 166, average_speed: 2.47, average_heartrate: 136, start_index: 632, end_index: 797 },
  { id: 64393, distance_meters: 1193.69, elapsed_time_seconds: 250, average_speed: 4.77, average_heartrate: 161, start_index: 798, end_index: 1047 },
  { id: 64394, distance_meters: 399.21, elapsed_time_seconds: 184, average_speed: 2.48, average_heartrate: 128, start_index: 1048, end_index: 1209 },
  { id: 64395, distance_meters: 1192.42, elapsed_time_seconds: 249, average_speed: 4.79, average_heartrate: 160, start_index: 1210, end_index: 1458 },
  { id: 64396, distance_meters: 415.06, elapsed_time_seconds: 183, average_speed: 2.27, average_heartrate: 135, start_index: 1459, end_index: 1642 },
  { id: 64397, distance_meters: 1191.7, elapsed_time_seconds: 248, average_speed: 4.81, average_heartrate: 161, start_index: 1643, end_index: 1891 },
  { id: 64398, distance_meters: 198.35, elapsed_time_seconds: 351, average_speed: 5.51, average_heartrate: 128, start_index: 1892, end_index: 1928 },
  { id: 64399, distance_meters: 202.32, elapsed_time_seconds: 79, average_speed: 2.56, average_heartrate: 143, start_index: 1929, end_index: 2008 },
  { id: 64400, distance_meters: 200.49, elapsed_time_seconds: 37, average_speed: 5.42, average_heartrate: 145, start_index: 2009, end_index: 2046 },
  { id: 64401, distance_meters: 198.37, elapsed_time_seconds: 80, average_speed: 2.48, average_heartrate: 144, start_index: 2047, end_index: 2126 },
  { id: 64402, distance_meters: 201.41, elapsed_time_seconds: 37, average_speed: 5.44, average_heartrate: 144, start_index: 2127, end_index: 2164 },
  { id: 64403, distance_meters: 209.72, elapsed_time_seconds: 84, average_speed: 2.5, average_heartrate: 144, start_index: 2165, end_index: 2248 },
  { id: 64404, distance_meters: 194.83, elapsed_time_seconds: 37, average_speed: 5.27, average_heartrate: 145, start_index: 2249, end_index: 2285 },
  { id: 64405, distance_meters: 205.8, elapsed_time_seconds: 75, average_speed: 2.74, average_heartrate: 147, start_index: 2286, end_index: 2361 },
  { id: 64406, distance_meters: 196.96, elapsed_time_seconds: 37, average_speed: 5.32, average_heartrate: 145, start_index: 2362, end_index: 2398 },
  { id: 64407, distance_meters: 206.52, elapsed_time_seconds: 90, average_speed: 2.68, average_heartrate: 148, start_index: 2399, end_index: 2475 },
  { id: 64408, distance_meters: 193.67, elapsed_time_seconds: 36, average_speed: 5.38, average_heartrate: 144, start_index: 2476, end_index: 2511 },
  { id: 64409, distance_meters: 201.48, elapsed_time_seconds: 72, average_speed: 2.8, average_heartrate: 147, start_index: 2512, end_index: 2584 },
  { id: 64410, distance_meters: 198.04, elapsed_time_seconds: 38, average_speed: 5.21, average_heartrate: 147, start_index: 2585, end_index: 2622 },
  { id: 64411, distance_meters: 207.64, elapsed_time_seconds: 82, average_speed: 2.53, average_heartrate: 146, start_index: 2623, end_index: 2704 },
  { id: 64412, distance_meters: 192.82, elapsed_time_seconds: 37, average_speed: 5.21, average_heartrate: 144, start_index: 2705, end_index: 2742 },
  { id: 64413, distance_meters: 201.53, elapsed_time_seconds: 102, average_speed: 2.88, average_heartrate: 137, start_index: 2743, end_index: 2812 },
  { id: 64414, distance_meters: 200.3, elapsed_time_seconds: 38, average_speed: 5.27, average_heartrate: 146, start_index: 2813, end_index: 2851 },
  { id: 64415, distance_meters: 207.73, elapsed_time_seconds: 73, average_speed: 2.85, average_heartrate: 148, start_index: 2852, end_index: 2925 },
  { id: 64416, distance_meters: 196.2, elapsed_time_seconds: 38, average_speed: 5.16, average_heartrate: 147, start_index: 2926, end_index: 2963 },
  { id: 64417, distance_meters: 1004.96, elapsed_time_seconds: 473, average_speed: 3.97, average_heartrate: 141, start_index: 2964, end_index: 3216 },
  { id: 64418, distance_meters: 1003.91, elapsed_time_seconds: 267, average_speed: 3.76, average_heartrate: 145, start_index: 3217, end_index: 3461 }
];

// #52506 u5 2026-07-19 21.1км, average_speed=3.715
const LAPS_52506 = [
  { id: 676641, distance_meters: 1001.5, elapsed_time_seconds: 269, average_speed: 3.723, average_heartrate: 116, start_index: 0, end_index: 269 },
  { id: 676642, distance_meters: 999, elapsed_time_seconds: 270, average_speed: 3.7, average_heartrate: 127, start_index: 269, end_index: 539 },
  { id: 676643, distance_meters: 997.5, elapsed_time_seconds: 267, average_speed: 3.736, average_heartrate: 132, start_index: 539, end_index: 806 },
  { id: 676644, distance_meters: 1001, elapsed_time_seconds: 268, average_speed: 3.7351, average_heartrate: 131, start_index: 806, end_index: 1074 },
  { id: 676645, distance_meters: 1002.5, elapsed_time_seconds: 271, average_speed: 3.6993, average_heartrate: 134, start_index: 1074, end_index: 1345 },
  { id: 676646, distance_meters: 998.5, elapsed_time_seconds: 267, average_speed: 3.7397, average_heartrate: 138, start_index: 1345, end_index: 1612 },
  { id: 676647, distance_meters: 1004, elapsed_time_seconds: 273, average_speed: 3.6777, average_heartrate: 136, start_index: 1612, end_index: 1885 },
  { id: 676648, distance_meters: 997, elapsed_time_seconds: 271, average_speed: 3.679, average_heartrate: 139, start_index: 1885, end_index: 2156 },
  { id: 676649, distance_meters: 997, elapsed_time_seconds: 268, average_speed: 3.7201, average_heartrate: 137, start_index: 2156, end_index: 2424 },
  { id: 676650, distance_meters: 1002, elapsed_time_seconds: 276, average_speed: 3.6304, average_heartrate: 140, start_index: 2424, end_index: 2700 },
  { id: 676651, distance_meters: 1000.5, elapsed_time_seconds: 267, average_speed: 3.7472, average_heartrate: 134, start_index: 2700, end_index: 2967 },
  { id: 676652, distance_meters: 997, elapsed_time_seconds: 272, average_speed: 3.6654, average_heartrate: 135, start_index: 2967, end_index: 3239 },
  { id: 676653, distance_meters: 1002.5, elapsed_time_seconds: 273, average_speed: 3.6722, average_heartrate: 137, start_index: 3239, end_index: 3512 },
  { id: 676654, distance_meters: 1001, elapsed_time_seconds: 271, average_speed: 3.6937, average_heartrate: 136, start_index: 3512, end_index: 3783 },
  { id: 676655, distance_meters: 1000, elapsed_time_seconds: 267, average_speed: 3.7453, average_heartrate: 140, start_index: 3783, end_index: 4050 },
  { id: 676656, distance_meters: 997, elapsed_time_seconds: 267, average_speed: 3.7341, average_heartrate: 139, start_index: 4050, end_index: 4317 },
  { id: 676657, distance_meters: 1002, elapsed_time_seconds: 267, average_speed: 3.7528, average_heartrate: 142, start_index: 4317, end_index: 4584 },
  { id: 676658, distance_meters: 1001.5, elapsed_time_seconds: 265, average_speed: 3.7792, average_heartrate: 145, start_index: 4584, end_index: 4849 },
  { id: 676659, distance_meters: 996.5, elapsed_time_seconds: 264, average_speed: 3.7746, average_heartrate: 143, start_index: 4849, end_index: 5113 },
  { id: 676660, distance_meters: 1001.5, elapsed_time_seconds: 268, average_speed: 3.7369, average_heartrate: 145, start_index: 5113, end_index: 5381 },
  { id: 676661, distance_meters: 1002.5, elapsed_time_seconds: 272, average_speed: 3.6857, average_heartrate: 144, start_index: 5381, end_index: 5653 },
  { id: 676662, distance_meters: 106, elapsed_time_seconds: 30, average_speed: 3.5333, average_heartrate: 144, start_index: 5653, end_index: 5683 }
];

// #51112 u11 2026-07-15 6.0км, average_speed=2.853
const LAPS_51112 = [
  { id: 683165, distance_meters: 1000, elapsed_time_seconds: 378, average_speed: 2.6455, average_heartrate: 122, start_index: 0, end_index: 378 },
  { id: 683166, distance_meters: 1003, elapsed_time_seconds: 358, average_speed: 2.8017, average_heartrate: 128, start_index: 378, end_index: 736 },
  { id: 683167, distance_meters: 999, elapsed_time_seconds: 346, average_speed: 2.8873, average_heartrate: 129, start_index: 736, end_index: 1082 },
  { id: 683168, distance_meters: 999, elapsed_time_seconds: 349, average_speed: 2.8625, average_heartrate: 137, start_index: 1082, end_index: 1431 },
  { id: 683169, distance_meters: 1000, elapsed_time_seconds: 338, average_speed: 2.9586, average_heartrate: 133, start_index: 1431, end_index: 1769 },
  { id: 683170, distance_meters: 999, elapsed_time_seconds: 334, average_speed: 2.991, average_heartrate: 142, start_index: 1769, end_index: 2103 }
];

// #50433 u10 2026-07-08 10.0км, average_speed=2.836
const LAPS_50433 = [
  { id: 682646, distance_meters: 1003, elapsed_time_seconds: 431, average_speed: 2.7182, average_heartrate: 102, start_index: 0, end_index: 370 },
  { id: 682647, distance_meters: 999.5, elapsed_time_seconds: 392, average_speed: 2.8804, average_heartrate: 110, start_index: 370, end_index: 718 },
  { id: 682648, distance_meters: 999.5, elapsed_time_seconds: 373, average_speed: 2.7997, average_heartrate: 107, start_index: 718, end_index: 1076 },
  { id: 682649, distance_meters: 1003, elapsed_time_seconds: 321, average_speed: 3.1246, average_heartrate: 110, start_index: 1076, end_index: 1397 },
  { id: 682650, distance_meters: 996.5, elapsed_time_seconds: 297, average_speed: 3.3552, average_heartrate: 109, start_index: 1397, end_index: 1694 },
  { id: 682651, distance_meters: 1000, elapsed_time_seconds: 398, average_speed: 2.5126, average_heartrate: 114, start_index: 1694, end_index: 2092 },
  { id: 682652, distance_meters: 1002, elapsed_time_seconds: 1391, average_speed: 2.6508, average_heartrate: 107, start_index: 2092, end_index: 2471 },
  { id: 682653, distance_meters: 999.5, elapsed_time_seconds: 561, average_speed: 2.761, average_heartrate: 104, start_index: 2471, end_index: 2836 },
  { id: 682654, distance_meters: 998.5, elapsed_time_seconds: 321, average_speed: 3.1106, average_heartrate: 103, start_index: 2836, end_index: 3157 },
  { id: 682655, distance_meters: 1002.5, elapsed_time_seconds: 370, average_speed: 2.7095, average_heartrate: 108, start_index: 3157, end_index: 3527 }
];

await runTest("interval detector finds mixed sets with rest inside the lap", () => {
  // COROS: спортсмен жмёт круг раз на повтор, отдых записан внутрь того же круга
  const structure = intervalsDetectorModule.detectWorkoutIntervals(LAPS_58206, {
    average_speed: 3.973
  });

  assert.ok(structure);
  assert.deepEqual(
    structure.sets.map((set) => set.label),
    ["3×1000 м", "5×400 м"]
  );
  assert.equal(structure.sets[0].pace_seconds_per_km, 201);
  assert.equal(structure.sets[1].pace_seconds_per_km, 186);
  assert.equal(structure.work_lap_ids.length, 8);
  // разминочные и заключительные километры остаются вне разметки
  assert.equal(structure.work_lap_ids.includes(LAPS_58206[0].id), false);
  assert.equal(structure.work_lap_ids.includes(LAPS_58206[LAPS_58206.length - 1].id), false);
  // отрезки отдаются с индексами стрима — по ним рисуются полосы на графиках
  assert.ok(structure.segments.every((segment) => segment.start_index !== null));
});

await runTest("interval detector separates sets of different rep length", () => {
  // 5×1200 по 3:28 и 10×200 по 3:09: единым порогом темпа они не разделяются
  const structure = intervalsDetectorModule.detectWorkoutIntervals(LAPS_2832, {
    average_speed: 3.829
  });

  assert.ok(structure);
  assert.deepEqual(
    structure.sets.map((set) => set.label),
    ["5×1,2 км", "10×200 м"]
  );
});

await runTest("interval detector ignores an even long run", () => {
  // 21 км ровным темпом, нарезка автокругами часов
  assert.equal(
    intervalsDetectorModule.detectWorkoutIntervals(LAPS_52506, { average_speed: 3.715 }),
    null
  );
});

await runTest("interval detector ignores a progression run", () => {
  // 6 км с разгоном 6:18 -> 5:34: структуры повторов нет
  assert.equal(
    intervalsDetectorModule.detectWorkoutIntervals(LAPS_51112, { average_speed: 2.853 }),
    null
  );
});

await runTest("interval detector ignores pace swings on watch auto-splits", () => {
  // 10 км с разбросом темпа по километрам и без подтверждения пульсом
  assert.equal(
    intervalsDetectorModule.detectWorkoutIntervals(LAPS_50433, { average_speed: 2.836 }),
    null
  );
});

await runTest("interval detector needs laps to work with", () => {
  assert.equal(intervalsDetectorModule.detectWorkoutIntervals([], { average_speed: 3 }), null);
  assert.equal(
    intervalsDetectorModule.detectWorkoutIntervals(LAPS_58206.slice(0, 2), { average_speed: 3.973 }),
    null
  );
});

// #58228, average_speed=3.571
const LAPS_58228 = [
  { id: 705352, distance_meters: 2000.5, elapsed_time_seconds: 659, average_speed: 3.0357, average_heartrate: 111, start_index: 0, end_index: 659 },
  { id: 705353, distance_meters: 1001.5, elapsed_time_seconds: 248, average_speed: 4.0383, average_heartrate: 133, start_index: 659, end_index: 907 },
  { id: 705354, distance_meters: 164, elapsed_time_seconds: 1458, average_speed: 2.5231, average_heartrate: 120, start_index: 907, end_index: 973 },
  { id: 705355, distance_meters: 994, elapsed_time_seconds: 196, average_speed: 5.0714, average_heartrate: 147, start_index: 973, end_index: 1169 },
  { id: 705356, distance_meters: 998, elapsed_time_seconds: 194, average_speed: 5.1443, average_heartrate: 168, start_index: 1169, end_index: 1363 },
  { id: 705357, distance_meters: 14, elapsed_time_seconds: 188, average_speed: 2.8, average_heartrate: 136, start_index: 1363, end_index: 1369 },
  { id: 705358, distance_meters: 391, elapsed_time_seconds: 70, average_speed: 5.5857, average_heartrate: 144, start_index: 1369, end_index: 1439 },
  { id: 705359, distance_meters: 226.5, elapsed_time_seconds: 109, average_speed: 2.078, average_heartrate: 143, start_index: 1439, end_index: 1548 },
  { id: 705360, distance_meters: 394.5, elapsed_time_seconds: 71, average_speed: 5.5563, average_heartrate: 148, start_index: 1548, end_index: 1619 },
  { id: 705361, distance_meters: 213, elapsed_time_seconds: 88, average_speed: 2.4205, average_heartrate: 150, start_index: 1619, end_index: 1707 },
  { id: 705362, distance_meters: 392, elapsed_time_seconds: 72, average_speed: 5.4444, average_heartrate: 153, start_index: 1707, end_index: 1779 },
  { id: 705363, distance_meters: 217, elapsed_time_seconds: 94, average_speed: 2.3085, average_heartrate: 148, start_index: 1779, end_index: 1873 },
  { id: 705364, distance_meters: 392, elapsed_time_seconds: 70, average_speed: 5.6, average_heartrate: 155, start_index: 1873, end_index: 1943 },
  { id: 705365, distance_meters: 222, elapsed_time_seconds: 98, average_speed: 2.2653, average_heartrate: 148, start_index: 1943, end_index: 2041 },
  { id: 705366, distance_meters: 397, elapsed_time_seconds: 72, average_speed: 5.5139, average_heartrate: 153, start_index: 2041, end_index: 2113 },
  { id: 705367, distance_meters: 221, elapsed_time_seconds: 95, average_speed: 2.3263, average_heartrate: 149, start_index: 2113, end_index: 2208 },
  { id: 705368, distance_meters: 401, elapsed_time_seconds: 73, average_speed: 5.4932, average_heartrate: 154, start_index: 2208, end_index: 2281 },
  { id: 705369, distance_meters: 34, elapsed_time_seconds: 310, average_speed: 0.281, average_heartrate: 131, start_index: 2281, end_index: 2404 },
  { id: 705370, distance_meters: 993, elapsed_time_seconds: 221, average_speed: 4.4932, average_heartrate: 148, start_index: 2404, end_index: 2625 },
  { id: 705371, distance_meters: 1335.7, elapsed_time_seconds: 757, average_speed: 2.9356, average_heartrate: 122, start_index: 2625, end_index: 3082 }
];

// #58249, average_speed=3.015
const LAPS_58249 = [
  { id: 705422, distance_meters: 795.6, elapsed_time_seconds: 208, average_speed: 3.825, average_heartrate: 137, start_index: 0, end_index: 208 },
  { id: 705423, distance_meters: 195.9, elapsed_time_seconds: 41, average_speed: 4.7783, average_heartrate: 155, start_index: 208, end_index: 249 },
  { id: 705424, distance_meters: 221.8, elapsed_time_seconds: 169, average_speed: 1.4039, average_heartrate: 130, start_index: 249, end_index: 408 },
  { id: 705425, distance_meters: 797.3, elapsed_time_seconds: 201, average_speed: 3.9665, average_heartrate: 145, start_index: 408, end_index: 609 },
  { id: 705426, distance_meters: 202.5, elapsed_time_seconds: 43, average_speed: 4.7093, average_heartrate: 158, start_index: 609, end_index: 652 },
  { id: 705427, distance_meters: 218.2, elapsed_time_seconds: 180, average_speed: 1.9307, average_heartrate: 127, start_index: 652, end_index: 766 },
  { id: 705428, distance_meters: 799.7, elapsed_time_seconds: 202, average_speed: 3.9589, average_heartrate: 144, start_index: 766, end_index: 968 },
  { id: 705429, distance_meters: 201.6, elapsed_time_seconds: 42, average_speed: 4.7988, average_heartrate: 159, start_index: 968, end_index: 1010 },
  { id: 705430, distance_meters: 255.6, elapsed_time_seconds: 194, average_speed: 1.3173, average_heartrate: 125, start_index: 1010, end_index: 1204 },
  { id: 705431, distance_meters: 802.6, elapsed_time_seconds: 202, average_speed: 3.9731, average_heartrate: 144, start_index: 1204, end_index: 1406 },
  { id: 705432, distance_meters: 200.7, elapsed_time_seconds: 43, average_speed: 4.667, average_heartrate: 160, start_index: 1406, end_index: 1449 },
  { id: 705433, distance_meters: 239.3, elapsed_time_seconds: 196, average_speed: 1.2209, average_heartrate: 126, start_index: 1449, end_index: 1645 },
  { id: 705434, distance_meters: 804, elapsed_time_seconds: 201, average_speed: 4.0001, average_heartrate: 146, start_index: 1645, end_index: 1846 },
  { id: 705435, distance_meters: 196.4, elapsed_time_seconds: 38, average_speed: 5.1684, average_heartrate: 163, start_index: 1846, end_index: 1884 },
  { id: 705436, distance_meters: 26.9, elapsed_time_seconds: 330, average_speed: 2.0662, average_heartrate: 161, start_index: 1884, end_index: 1898 },
  { id: 705437, distance_meters: 93.6, elapsed_time_seconds: 16, average_speed: 5.8519, average_heartrate: 115, start_index: 1898, end_index: 1914 },
  { id: 705438, distance_meters: 99.8, elapsed_time_seconds: 61, average_speed: 1.6359, average_heartrate: 129, start_index: 1914, end_index: 1975 },
  { id: 705439, distance_meters: 100.2, elapsed_time_seconds: 18, average_speed: 5.5678, average_heartrate: 126, start_index: 1975, end_index: 1993 },
  { id: 705440, distance_meters: 115.5, elapsed_time_seconds: 79, average_speed: 1.4624, average_heartrate: 127, start_index: 1993, end_index: 2072 },
  { id: 705441, distance_meters: 106.8, elapsed_time_seconds: 17, average_speed: 6.2806, average_heartrate: 124, start_index: 2072, end_index: 2089 },
  { id: 705442, distance_meters: 131.3, elapsed_time_seconds: 95, average_speed: 1.3819, average_heartrate: 124, start_index: 2089, end_index: 2184 },
  { id: 705443, distance_meters: 104.1, elapsed_time_seconds: 18, average_speed: 5.7817, average_heartrate: 121, start_index: 2184, end_index: 2202 },
  { id: 705444, distance_meters: 129.5, elapsed_time_seconds: 82, average_speed: 1.5788, average_heartrate: 127, start_index: 2202, end_index: 2284 },
  { id: 705445, distance_meters: 107.9, elapsed_time_seconds: 17, average_speed: 6.3471, average_heartrate: 124, start_index: 2284, end_index: 2301 }
];

await runTest("interval detector marks tempo blocks next to the repeats", () => {
  // 2 км в темпе до серии и километр после неё — работа, хотя повторов у них нет
  const structure = intervalsDetectorModule.detectWorkoutIntervals(LAPS_58228, {
    average_speed: 3.571
  });

  assert.ok(structure);
  assert.deepEqual(
    structure.sets.map((set) => set.label),
    ["2 км", "6×400 м", "1000 м"]
  );
  // разминочные 2 км по 5:29 работой не считаются
  assert.equal(structure.work_lap_ids.includes(LAPS_58228[0].id), false);
});

await runTest("interval detector catches a repeat that opens the workout", () => {
  // 5×(800 + рывок 200): первый повтор идёт самым первым кругом, слева от него
  // нет восстановления, а справа рывок быстрее — контраста нет ни с одной стороны
  const structure = intervalsDetectorModule.detectWorkoutIntervals(LAPS_58249, {
    average_speed: 3.015
  });

  assert.ok(structure);
  const eightHundreds = structure.sets.find((set) => set.label.startsWith("5×800"));
  assert.ok(eightHundreds);
  assert.equal(structure.work_lap_ids.includes(LAPS_58249[0].id), true);
  // последнее ускорение обрывается вместе с записью — «4×100» вместо пяти
  assert.ok(structure.sets.some((set) => set.label === "5×100 м"));
  assert.equal(structure.work_lap_ids.includes(LAPS_58249[LAPS_58249.length - 1].id), true);
});

await runTest("overlapping summaries give way to individual laps and stream boundaries", () => {
  // 11.12: 9050 м поверх километров, ещё два длинных круга поверх ускорений.
  const boundaries = [
    [0,0],[304,1001],[620,2001],[940,2998],[1260,4001],[1576,5000],[1860,6002],
    [2137,7001],[2422,7998],[2745,9000],[3086,10001],[3104,10051],[3125,10151],
    [3163,10254],[3186,10371],[3219,10457],[3240,10562],[3275,10653],[3298,10770],
    [3335,10867],[3356,10977],[3362,11000],[3391,11065],[3410,11171],[3449,11269],
    [3469,11376],[3504,11465],[3528,11594],[3571,11690],[3592,11798],[3628,11890],
    [3647,11989],[3649,12001],[3684,12087],[3987,13000],[4329,14000],[4655,15003],[4663,15023]
  ];
  const distance: number[] = [];
  for (const [index, meters] of boundaries) distance[index] = meters;
  const time = Array.from({ length: distance.length }, (_, i) => i);
  const streams = { distance, time, altitude: time, heartrate: time.map(() => 140),
    cadence: [], velocity_smooth: [], latlng: [[0, 0] as [number, number]] };
  const spans = [
    [0,304],[304,3104],[620,940],[940,1260],[1260,1576],[1576,1860],[1860,2137],
    [2137,2422],[2422,2745],[2745,3086],[3086,3362],[3125,3163],[3163,3186],
    [3186,3219],[3219,3240],[3240,3275],[3275,3298],[3298,3335],[3335,3356],
    [3356,3391],[3391,3649],[3410,3449],[3449,3469],[3469,3504],[3504,3528],
    [3528,3571],[3571,3592],[3592,3628],[3628,3647],[3647,3684],[3684,3987],
    [3987,4329],[4329,4655]
  ];
  const laps = spans.map(([start, end], i) => ({
    id: i + 1, start_index: start, end_index: end, name: null,
    distance_meters: distance[end] - distance[start], elapsed_time_seconds: end - start,
    average_speed: (distance[end] - distance[start]) / (end - start),
    average_heartrate: 145, elevation_gain: 1
  }));
  const workout = { average_speed: 3.221, distance_meters: 15023 };
  const view = gpsFixModule.applyWorkoutCorrectionToView(workout, laps, streams, null);
  assert.equal(view.laps[1].distance_meters, 1000);
  assert.equal(view.laps[1].elapsed_time_seconds, 316);
  assert.equal(view.laps[1].average_heartrate, 140);
  assert.equal(view.laps[2].average_heartrate, 145);
  assert.equal(new Set(view.laps.map(lap => lap.id)).size, view.laps.length);
  assert.ok(view.laps.every((lap, i) => i === 0 || lap.start_index === view.laps[i - 1].end_index));
  // Последние 20 м за 8 с не входят в импортированные круги.
  assert.equal(view.laps.reduce((sum, lap) => sum + lap.distance_meters, 0), 15003);
  assert.equal(laps[1].distance_meters, 9050);
  assert.deepEqual(view.structure?.sets.map(set => set.label), ["10×100 м"]);
  assert.deepEqual(view.structure?.segments.map(s => s.start_index),
    [3104,3163,3219,3275,3335,3391,3449,3504,3571,3628]);
  assert.equal(gpsFixModule.applyWorkoutCorrectionToView(workout, laps, null, null).laps, laps);
});

await runTest("a final stride confirms the series even when the first one was faster", () => {
  // 12.12: 91 м за 17 с, два повтора за 21 с, запись закончена на 97 м за 20 с.
  const rows = [[997,321],[1002.5,325],[1000,348],[1000.5,316],[998,365],[1002,315],
    [827,430,309],[91,17],[130,70],[99,21],[122.5,74],[101.5,21],[119,80],[97,20]];
  const laps = rows.map(([m, sec, moving], i) => ({
    id: i + 1, distance_meters: m, elapsed_time_seconds: sec,
    average_speed: m / (moving ?? sec), average_heartrate: null
  }));
  const workout = { average_speed: 2.918 };
  const structure = intervalsDetectorModule.detectWorkoutIntervals(laps, workout);
  assert.deepEqual(structure?.sets.map(set => set.label), ["4×100 м"]);
  assert.deepEqual(structure?.work_lap_ids, [8, 10, 12, 14]);
  // Два повтора и случайный обрыв не подтверждают серию.
  const pair = laps.slice(8, -1);
  assert.equal(intervalsDetectorModule.detectWorkoutIntervals([...pair,
    { ...laps.at(-1)!, distance_meters: 35, elapsed_time_seconds: 7 }], workout), null);
});

await runTest("strides include a faster first 100 m but exclude a short surge and implausible outlier", () => {
  const detect = (meters: number, seconds: number) => {
    const rows = [[1000,330],[1000,330],[1000,320],[meters,seconds],[120,70],[100,21],[120,70],[100,21],[120,70],[100,20]];
    const laps = rows.map(([m, sec], i) => ({
      id: i + 1, distance_meters: m, elapsed_time_seconds: sec, average_speed: m / sec, average_heartrate: null
    }));
    return intervalsDetectorModule.detectWorkoutIntervals(laps, { average_speed: 2.96 })?.work_lap_ids;
  };
  assert.deepEqual(detect(100, 17), [4, 6, 8, 10]);
  assert.deepEqual(detect(60, 12), [6, 8, 10]);
  assert.deepEqual(detect(100, 14), [6, 8, 10]);
});

await runTest("intervals stream parser fills null holes instead of dropping the stream", () => {
  // Suunto: первые секунды до захвата спутников + пауза внутри записи приходят как null,
  // строгий парсер выбрасывал весь distance — тренировка оставалась без потока дистанции
  const distance = intervalsModule.parseInterpolatedNumberStream([0, null, null, 300, 400, null, 600]);
  assert.equal(distance.length, 7);
  assert.deepEqual(distance, [0, 100, 200, 300, 400, 500, 600]);

  // хвост и голова без значений — держим ближайшее известное, длина не меняется
  assert.deepEqual(
    intervalsModule.parseInterpolatedNumberStream([null, null, 170, 172, null]),
    [170, 170, 170, 172, 172]
  );

  // поток без единого числа по-прежнему пустой, чужие типы не ломают разбор
  assert.deepEqual(intervalsModule.parseInterpolatedNumberStream([null, null]), []);
  assert.deepEqual(intervalsModule.parseInterpolatedNumberStream(undefined), []);
  assert.deepEqual(intervalsModule.parseInterpolatedNumberStream(["12", null, 4]), [4, 4, 4]);
});

await runTest("latlng zip keeps index alignment when points are missing", () => {
  const pairs = intervalsModule.zipLatLng({
    type: "latlng",
    data: [null, 54.72, 54.73, null, null, 54.75],
    data2: [null, 55.94, 55.95, null, null, 55.97]
  });

  assert.equal(pairs.length, 6);
  // до первой точки — первая известная, в дырке — последняя известная (стоянка на месте)
  assert.deepEqual(pairs[0], [54.72, 55.94]);
  assert.deepEqual(pairs[3], [54.73, 55.95]);
  assert.deepEqual(pairs[4], [54.73, 55.95]);
  assert.deepEqual(pairs[5], [54.75, 55.97]);

  assert.deepEqual(
    intervalsModule.zipLatLng({ type: "latlng", data: [null, null], data2: [null, null] }),
    []
  );
});

await runTest("activity name drops intervals.icu summaries built on broken GPS", () => {
  assert.equal(
    intervalsModule.sanitizeActivityName(
      "8 x  100м @ 241.9 км/ч   0'14 мин/км Ср. 140 (Макс. 142) уд/мин ;"
    ),
    "Тренировка"
  );
  // темп из того же сбоя, но без скорости в названии
  assert.equal(intervalsModule.sanitizeActivityName("5 x 400м 1'02 мин/км"), "Тренировка");
  assert.equal(intervalsModule.sanitizeActivityName(null), "Тренировка");

  // живые названия не трогаем, включая честную сводку по кругам
  assert.equal(intervalsModule.sanitizeActivityName("Morning Бег"), "Morning Бег");
  assert.equal(
    intervalsModule.sanitizeActivityName("8 x  100м @ 18.5 км/ч   3'14 мин/км ;"),
    "8 x  100м @ 18.5 км/ч   3'14 мин/км ;"
  );
});

await runTest("intervals credentials check retries a rate-limited request", async () => {
  const calls: string[] = [];
  const fetchMock = mock.method(globalThis, "fetch", async (url: string) => {
    calls.push(String(url));
    if (calls.length < 3) {
      // Retry-After в секундах: ждём ровно столько, а не свою паузу
      return new Response("", { status: 429, headers: { "retry-after": "0" } });
    }
    return new Response(JSON.stringify({ id: "i1", name: "Аня" }), { status: 200 });
  });

  try {
    const result = await intervalsModule.verifyIntervalsCredentials("i1", "key");
    assert.deepEqual(result, { ok: true, athleteName: "Аня" });
    assert.equal(calls.length, 3);
  } finally {
    fetchMock.mock.restore();
  }
});

await runTest("intervals fetch gives up after the retry budget and reports the failure", async () => {
  const calls: string[] = [];
  const fetchMock = mock.method(globalThis, "fetch", async (url: string) => {
    calls.push(String(url));
    return new Response("", { status: 429, headers: { "retry-after": "0" } });
  });

  try {
    const result = await intervalsModule.verifyIntervalsCredentials("i1", "key");
    assert.equal(result.ok, false);
    assert.equal(calls.length, 4); // первый запрос + три повтора
  } finally {
    fetchMock.mock.restore();
  }
});

await runTest("requireAuth takes role and coach from the database, not the 30-day token", async () => {
  const queryMock = mock.method(dbModule.pool, "query", async () => ({
    rows: [{ id: 5, username: "ivan", full_name: "Иван", avatar_url: null, role: "trainer", coach_id: null }]
  }));
  const request = {
    user: { id: 5, username: "ivan", fullName: "Иван", avatarUrl: null, role: "athlete", coachId: 2 },
    jwtVerify: async () => {}
  };
  try {
    await authModule.requireAuth(request as never);
    assert.equal(request.user.role, "trainer");
    assert.equal(request.user.coachId, null);
  } finally {
    queryMock.mock.restore();
  }
});

await runTest("requireAuth rejects a valid token of a deleted user with 401", async () => {
  const queryMock = mock.method(dbModule.pool, "query", async () => ({ rows: [] }));
  const request = {
    user: { id: 9, username: "gone", fullName: "Gone", avatarUrl: null, role: "athlete", coachId: 2 },
    jwtVerify: async () => {}
  };
  try {
    await assert.rejects(authModule.requireAuth(request as never), (error: { statusCode?: number }) => {
      assert.equal(error.statusCode, 401);
      return true;
    });
  } finally {
    queryMock.mock.restore();
  }
});

await runTest("Telegram Start opens the athlete inbox without granting bot management", async () => {
  const previousToken = config.TELEGRAM_BOT_TOKEN;
  const previousAdminChat = config.TELEGRAM_ADMIN_CHAT_ID;
  config.TELEGRAM_BOT_TOKEN = "test-token";
  config.TELEGRAM_ADMIN_CHAT_ID = undefined;
  const queryMock = mock.method(dbModule.pool, "query", async (sql: string, values: string[]) => {
    if (sql.includes("telegram_user_id")) return { rowCount: values[0] === "101" ? 1 : 0 };
    if (sql.includes("app_settings")) return { rows: [] };
    return { rows: values[0] === "303" ? [{ "?column?": 1 }] : [] };
  });
  const sent: Array<{
    chat_id: string;
    text: string;
    reply_markup?: { inline_keyboard: Array<Array<{ web_app?: { url: string }; callback_data?: string }>> };
  }> = [];
  const fetchMock = mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.match(url, /\/sendMessage$/);
    sent.push(JSON.parse(String(options.body)));
    return new Response(null, { status: 200 });
  });
  const command = (id: number, text: string) =>
    telegramCommandsModule.handleTelegramUpdate({ message: { chat: { id, type: "private" }, text } });

  try {
    await command(101, "/start");
    await command(202, "/start notifications");
    await command(101, "/force");
    await command(303, "/start");
    assert.deepEqual(sent.map(message => message.chat_id), ["101", "202", "101", "303"]);
    assert.match(sent[0].text, /личные комментарии тренера/);
    assert.match(sent[0].reply_markup!.inline_keyboard[0][0].web_app!.url, /\/athlete$/);
    assert.match(sent[1].text, /Войди в свой аккаунт/);
    assert.match(sent[2].text, /Нет доступа/);
    assert.equal(sent[2].reply_markup, undefined);
    assert.equal(sent[3].reply_markup!.inline_keyboard[0][0].callback_data, "force_all");
  } finally {
    fetchMock.mock.restore();
    queryMock.mock.restore();
    config.TELEGRAM_BOT_TOKEN = previousToken;
    config.TELEGRAM_ADMIN_CHAT_ID = previousAdminChat;
  }
});

await runTest("a trainer's private workout comment reaches the athlete's linked Telegram chat", async () => {
  const app = Fastify();
  await app.register(jwt, { secret: "test-secret" });
  const { trainerRoutes } = await import("./routes/trainer.js");
  await app.register(trainerRoutes);
  const token = app.jwt.sign({
    id: 5, username: "coach", fullName: "Тренер", avatarUrl: null, role: "trainer", coachId: null
  });
  const previousToken = config.TELEGRAM_BOT_TOKEN;
  config.TELEGRAM_BOT_TOKEN = "test-token";
  const queryMock = mock.method(dbModule.pool, "query", async (sql: string) => {
    if (sql.includes("password_hash") || sql.includes("from users where id")) {
      return { rows: [{ id: 5, username: "coach", full_name: "Тренер", role: "trainer" }] };
    }
    if (sql.includes("select 1 from workouts")) return { rows: [{}] };
    if (sql.includes("insert into workout_comments")) return { rows: [{ id: 42 }] };
    if (sql.includes("as chat_id")) {
      assert.match(sql, /a\.telegram_user_id::text as chat_id/);
      return { rows: [{ chat_id: "101", name: "Утренний бег", coach_name: "Тренер" }] };
    }
    return { rows: [] };
  });
  const sent: Array<{ chat_id: string; text: string; reply_markup: { inline_keyboard: Array<Array<{ web_app: { url: string } }>> } }> = [];
  const fetchMock = mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    sent.push(JSON.parse(String(options.body)));
    return new Response(null, { status: 200 });
  });

  try {
    const postComment = (channel: string) => app.inject({
      method: "POST", url: "/api/trainer/workouts/12/comments",
      headers: { authorization: `Bearer ${token}` },
      payload: { channel, body: "Хороший темп & ровные круги" }
    });
    assert.equal((await postComment("club")).statusCode, 200);
    assert.equal(sent.length, 0);
    assert.equal((await postComment("coach")).statusCode, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].chat_id, "101");
    assert.match(sent[0].text, /Хороший темп &amp; ровные круги/);
    assert.match(sent[0].reply_markup.inline_keyboard[0][0].web_app.url, /\/athlete\/workouts\/12$/);
  } finally {
    await app.close();
    fetchMock.mock.restore();
    queryMock.mock.restore();
    config.TELEGRAM_BOT_TOKEN = previousToken;
  }
});

const PNG_SIGNATURE = "89504e470d0a1a0a";

await runTest("period card renders a PNG with the bundled fonts", async () => {
  const png = await cardsModule.renderPeriodCard({
    athleteName: "Анна Бегунова",
    title: "Сентябрь",
    totalDistanceMeters: 26090,
    totalMovingTimeSeconds: 7239,
    averageSpeed: 3.6,
    averageHeartrate: 151,
    totalCalories: null,
    totalElevationGain: 180,
    workoutCount: 2,
    zonePercentages: zoneShares([60, 120, 100, 80, 40], [144, 152, 161, 169])
  });
  assert.equal(png.subarray(0, 8).toString("hex"), PNG_SIGNATURE);
});

await runTest("workout card renders a 7-hour run with a route and without heart rate", async () => {
  const route: Array<[number, number]> = Array.from({ length: 50 }, (_, index) => [55.75 + index * 1e-4, 37.6 + index * 2e-4]);
  const png = await cardsModule.renderWorkoutCard({
    athleteName: "Анна Бегунова",
    dateLabel: "25 сентября",
    distanceMeters: 62300,
    movingTimeSeconds: 7 * 3600 + 40 * 60 + 20,
    averageSpeed: 2.25,
    averageHeartrate: null,
    elevationGain: 0,
    calories: null,
    averageCadence: null,
    maxHeartrate: null,
    route,
    zonePercentages: null
  });
  assert.equal(png.subarray(0, 8).toString("hex"), PNG_SIGNATURE);
  assert.equal(cardsModule.formatClock(7 * 3600 + 40 * 60 + 20), "7:40:20");
});

await runTest("card titles name the month and the week in Russian", () => {
  assert.equal(telegramModule.formatCardMonthTitle("2026-09-01"), "Сентябрь");
  assert.equal(telegramModule.formatCardWeekTitle("2026-09-14"), "14–20 сентября");
  assert.equal(telegramModule.formatCardWeekTitle("2026-09-28"), "28 сен – 4 окт");
  // 19:30 UTC — уже следующий день по Екатеринбургу
  assert.equal(telegramModule.formatCardWorkoutDate("2026-09-25T19:30:00Z"), "26 сентября");
});

await runTest("elevation gain ignores barometer noise but counts real climbs", () => {
  // ровная дорога с шумом ±0.8 м — набора нет
  const flat = Array.from({ length: 600 }, (_, index) => 90 + (index % 2 === 0 ? 0.8 : -0.8));
  assert.equal(intervalsModule.computeElevationGain(flat), 0);
  // подъём на 20 м и спуск обратно с тем же шумом — 20 м, а не сумма всех дрожаний
  const hill = [
    ...Array.from({ length: 200 }, (_, index) => 90 + index / 10 + (index % 2 ? 0.8 : -0.8)),
    ...Array.from({ length: 200 }, (_, index) => 110 - index / 10 + (index % 2 ? 0.8 : -0.8))
  ];
  const gain = intervalsModule.computeElevationGain(hill)!;
  assert.ok(gain >= 18 && gain <= 22, `gain ${gain}`);
  assert.equal(intervalsModule.computeElevationGain([]), null);
});

await runTest("late weekly and monthly reports are not queued after a 48h window", async () => {
  let queries = 0;
  const queryMock = mock.method(dbModule.pool, "query", async () => {
    queries += 1;
    return { rows: [] };
  });
  try {
    // неделя 12–18 октября, отправка вс 18.10 22:00 UTC+5 = 17:00Z
    await telegramNotificationsModule.enqueueWeeklyTelegramReports(new Date("2026-10-18T18:00:00Z"));
    assert.equal(queries, 1, "within the window the weekly report is queued");
    await telegramNotificationsModule.enqueueWeeklyTelegramReports(new Date("2026-10-20T18:00:00Z"));
    assert.equal(queries, 1, "two days later nothing is queued");
    // сентябрь, отправка 1.10 09:00 UTC+5 = 04:00Z
    await telegramNotificationsModule.enqueueMonthlyTelegramReports(new Date("2026-10-01T05:00:00Z"));
    assert.equal(queries, 2, "within the window the monthly report is queued");
    await telegramNotificationsModule.enqueueMonthlyTelegramReports(new Date("2026-10-18T05:00:00Z"));
    assert.equal(queries, 2, "weeks later the September report is not queued");
  } finally {
    queryMock.mock.restore();
  }
});

await runTest("telegram mini app initData is accepted only with a valid fresh signature", () => {
  const botToken = "123456:test-bot-token";
  const now = 1_790_000_000;
  const fields = {
    auth_date: String(now - 60),
    query_id: "AAH",
    user: JSON.stringify({ id: 4242, first_name: "Макс", username: "Max_Runner" })
  };
  const initData = signTelegramInitData(fields, botToken);

  assert.deepEqual(telegramAuthModule.verifyTelegramInitData(initData, botToken, now), {
    id: 4242,
    username: "Max_Runner",
    firstName: "Макс"
  });
  assert.equal(telegramAuthModule.verifyTelegramInitData(initData, "999:other-bot", now), null, "other bot");
  const tampered = initData.replace("4242", "4243");
  assert.equal(telegramAuthModule.verifyTelegramInitData(tampered, botToken, now), null, "tampered user");
  assert.equal(
    telegramAuthModule.verifyTelegramInitData(initData, botToken, now + 2 * 24 * 60 * 60),
    null,
    "stale auth_date"
  );
  assert.equal(telegramAuthModule.verifyTelegramInitData("user=%7B%7D", botToken, now), null, "no hash");
});

await runTest("telegram usernames are normalized from @, links and case", () => {
  assert.equal(telegramAuthModule.normalizeTelegramUsername("@Max_Runner"), "max_runner");
  assert.equal(telegramAuthModule.normalizeTelegramUsername("https://t.me/max_runner"), "max_runner");
  assert.equal(telegramAuthModule.normalizeTelegramUsername(" t.me/Max_Runner "), "max_runner");
  assert.equal(telegramAuthModule.normalizeTelegramUsername("макс"), null);
  assert.equal(telegramAuthModule.normalizeTelegramUsername("@a b"), null);
});

await runTest("week streak keeps going while the current week is still empty", () => {
  const { countWeekStreak } = weeklyVolumeModule;
  assert.equal(countWeekStreak([true, true, true, true]), 4);
  assert.equal(countWeekStreak([false, true, true, false]), 2, "empty current week doesn't break the streak");
  assert.equal(countWeekStreak([true, false, true, true]), 2);
  assert.equal(countWeekStreak([true, true, false, false]), 0, "a whole missed week does");
  assert.equal(countWeekStreak([]), 0);
});

await runTest("holiday stories cover 15 December to 15 January inclusive in club time", async () => {
  const { holidayYear } = await import("./lib/story-season.js");
  assert.equal(holidayYear("2026-12-14T18:59:59.999Z"), null);
  assert.equal(holidayYear("2026-12-14T19:00:00Z"), "2026");
  assert.equal(holidayYear("2026-12-31T19:00:00Z"), "2026");
  assert.equal(holidayYear("2027-01-15T18:59:59.999Z"), "2026");
  assert.equal(holidayYear("2027-01-15T19:00:00Z"), null);
  assert.equal(holidayYear("2027-12-15T00:00:00Z"), "2027");
});

await runTest("story card renders a 1080x1920 PNG with and without a route", async () => {
  const base = {
    title: "Темповый бег", athleteName: "Анна", dateLabel: "7 ноября",
    distanceMeters: 10234, movingTimeSeconds: 3021, averageSpeed: 3.39, averageHeartrate: 151, elevationGain: 34,
    zonePercentages: zoneShares([60, 120, 100, 80, 40], [144, 152, 161, 169])
  };
  const withRoute = await cardsModule.renderStoryCard({
    ...base,
    route: [[54.73, 55.95], [54.735, 55.955], [54.74, 55.95], [54.735, 55.945], [54.73, 55.95]]
  });
  const withoutRoute = await cardsModule.renderStoryCard({ ...base, route: null });
  const winter = await cardsModule.renderStoryCard({ ...base, newYear: true, route: null });
  assert.ok(!winter.equals(withoutRoute));
  for (const png of [withRoute, withoutRoute, winter]) {
    assert.equal(png.subarray(1, 4).toString(), "PNG");
    assert.equal(png.readUInt32BE(16), 1080);
    assert.equal(png.readUInt32BE(20), 1920);
  }
});

await runTest("athlete month closes at Yekaterinburg midnight and carries distance through rest days", () => {
  const { lastCompletedMonth, summarizeAthleteMonth } = athleteMonthModule;
  assert.equal(lastCompletedMonth(new Date("2026-11-30T18:59:59Z")), "2026-10");
  assert.equal(lastCompletedMonth(new Date("2026-11-30T19:00:00Z")), "2026-11");
  assert.equal(lastCompletedMonth(new Date("2026-12-31T19:00:00Z")), "2026-12");
  assert.equal(summarizeAthleteMonth("2024-02", []), null);
  const summary = summarizeAthleteMonth("2024-02", [
    { day: 29, meters: 12000, seconds: 4000, workouts: 1 },
    { day: 2, meters: 5000, seconds: 1800, workouts: 2 }
  ]);
  assert.ok(summary);
  assert.equal(summary.cumulativeMeters.length, 29);
  assert.deepEqual(summary.cumulativeMeters.slice(0, 3), [0, 5000, 5000]);
  assert.equal(summary.cumulativeMeters.at(-1), summary.distanceMeters);
  assert.equal(summary.distanceMeters, 17000);
  assert.equal(summary.movingTimeSeconds, 5800);
  assert.equal(summary.workoutCount, 3);
});

await runTest("personal bests use official times and standard distances with tolerance", () => {
  const row = (id: number, date: string, meters: number, time: number | null, status: "finished" | "planned" = "finished") => ({
    id, user_id: 1, status, race_date: date, name: `race ${id}`, city: null, distance_meters: meters,
    official_time_seconds: time, goal_time_seconds: null, place_overall: null, participants: null,
    place_category: null, protocol_url: null, note: null, workout_id: null
  });
  const { bests, recordIds } = raceResultsModule.computePersonalBests([
    row(1, "2025-09-14", 10000, 2950),
    row(2, "2026-05-17", 10050, 2878),
    row(3, "2026-06-01", 10000, 2900),
    row(4, "2026-09-07", 21100, 6552),
    row(5, "2026-11-30", 21097, null, "planned"),
    row(6, "2026-08-01", 8000, 1800)
  ]);
  const ten = bests.find((best) => best.distanceMeters === 10000)!;
  assert.equal(ten.result?.id, 2, "10.05 km counts as 10 km");
  assert.equal(ten.improvementSeconds, 72);
  assert.deepEqual([...recordIds].sort(), [1, 2, 4], "a record at the time it was run");
  assert.equal(bests.find((best) => best.distanceMeters === 21097)!.improvementSeconds, null, "first half marathon");
  assert.equal(bests.find((best) => best.distanceMeters === 42195)!.result, null);
});

await runTest("fitness: form, fatigue and freshness like TrainingPeaks", () => {
  const days = (loads: number[]) => loads.map((load, index) => ({ date: `d${index}`, load }));
  // ровная нагрузка 50 каждый день 200 дней — форма и усталость сходятся к 50, свежесть к 0
  const steady = fitnessModule.computeFitnessSeries(days(Array(200).fill(50)));
  const steadySummary = fitnessModule.summarizeFitness(steady)!;
  assert.ok(Math.abs(steadySummary.ctl - 50) <= 1 && Math.abs(steadySummary.atl - 50) <= 1);
  assert.equal(steadySummary.zone, "neutral");
  // неделя отдыха после нагрузки — свежий
  const taper = fitnessModule.summarizeFitness(fitnessModule.computeFitnessSeries(days([...Array(120).fill(60), ...Array(8).fill(0)])))!;
  assert.equal(taper.zone, "fresh");
  assert.ok(taper.ramp7 < 0, "форма падает на отдыхе");
  // резкий скачок нагрузки — перегруз
  const spike = fitnessModule.summarizeFitness(fitnessModule.computeFitnessSeries(days([...Array(60).fill(30), ...Array(10).fill(150)])))!;
  assert.equal(spike.zone, "overload");
  assert.equal(fitnessModule.freshnessZone(-15), "productive");
});

await runTest("pace zones: Daniels threshold from a race and zone split", () => {
  // 10 км за 39:19 → порог около 4:03 /км (часы спортсмена показывают 4:01)
  const threshold = paceZonesModule.thresholdFromRace(10000, 39 * 60 + 19)!;
  assert.ok(threshold >= 238 && threshold <= 248, `threshold ${threshold}`);
  // ровный бег по 5:00 при пороге 4:00 (300/240 = 1,25) — весь в «Лёгком»
  const distance = Array.from({ length: 601 }, (_, i) => i * (1000 / 300));
  const time = Array.from({ length: 601 }, (_, i) => i);
  const zones = paceZonesModule.paceZoneSecondsFromStream(distance, time, 240);
  // последняя секунда не попадает в окно сглаживания — допускаем пару секунд
  assert.ok(zones[0]! >= 595, `easy ${zones[0]}`);
  assert.deepEqual(zones.slice(1), [0, 0, 0, 0]);
});

await runTest("interval detector: indoor run without GPS is labelled by rep time", () => {
  // манеж 10.11.2026: 3 отрезка ~4 мин и 4 ускорения по 15 с, дистанция — с акселерометра
  const rows = [[1006,355,353],[1000,423,350],[1003,326,325],[942,541,264],[20,122,1792],[901,253,281],[25,121,1000],[910,251,276],[26,208,1211],[100,18,179],[56,80,503],[77,15,196],[43,89,634],[80,16,199],[50,74,360],[69,14,204],[72,10,139]];
  const laps = rows.map(([m, sec, pace], i) => ({ id: i + 1, distance_meters: m!, elapsed_time_seconds: sec!, average_speed: 1000 / pace!, average_heartrate: 140 }));
  const structure = intervalsDetectorModule.detectWorkoutIntervals(laps, { average_speed: 3.06 }, { noGps: true });
  assert.ok(structure);
  assert.deepEqual(structure.sets.map((set) => set.label), ["3×4:11", "4×15 с"]);
  assert.ok(structure.sets.every((set) => set.by_time));
});

await runTest("year history reconciliation classifies matched, excluded, conflict, missing and club timezone", async () => {
  const { classifyYearActivities } = await import("./lib/year-history.js");
  const baseAct = {
    strava_id: null,
    type: "Run",
    name: "Пробежка",
    distance: 10000,
    moving_time: 3000,
    elapsed_time: 3050,
    total_elevation_gain: 50,
    average_speed: 3.33,
    average_heartrate: 145,
    max_heartrate: 165,
    gap: null,
    average_cadence: null,
    average_stride: null,
    icu_training_load: null,
    device_name: "COROS PACE 3"
  };

  const summary = classifyYearActivities(
    [
      // 31.12.2025 20:00 UTC = 01.01.2026 01:00 по Екатеринбургу -> январь 2026 (missing)
      { ...baseAct, id: "i_jan_new", start_date: "2025-12-31T20:00:00Z", name: "Новогодняя", distance: 5000, moving_time: 1500 },
      // Уже в БД по intervals source_activity_id -> matched
      { ...baseAct, id: "i_matched", start_date: "2026-07-05T05:00:00Z", distance: 12000, moving_time: 3600 },
      // Уже в БД по strava_id -> matched
      { ...baseAct, id: "i_strava_match", strava_id: "999001", start_date: "2026-04-10T06:00:00Z", distance: 8000, moving_time: 2400 },
      // Спорная пара: нет strava_id, но старт отличается на 4 минуты и дистанция близка к Strava-записи в БД -> conflict
      { ...baseAct, id: "i_conflict", start_date: "2026-05-12T06:04:00Z", distance: 10150, moving_time: 3020 },
      // Удалена ранее -> excluded
      { ...baseAct, id: "i_deleted", start_date: "2026-02-14T07:00:00Z", distance: 6000, moving_time: 1800 }
    ],
    [
      {
        id: 10, source: "intervals", source_activity_id: "i_matched", strava_activity_id: null,
        name: "Июль", start_date: "2026-07-05T05:00:00Z", distance_meters: 12000, moving_time_seconds: 3600,
        corrected_distance_meters: 12500, corrected_moving_time_seconds: null
      },
      {
        id: 11, source: "strava", source_activity_id: null, strava_activity_id: "999001",
        name: "Апрель", start_date: "2026-04-10T06:00:00Z", distance_meters: 8000, moving_time_seconds: 2400,
        corrected_distance_meters: null, corrected_moving_time_seconds: null
      },
      {
        id: 12, source: "strava", source_activity_id: null, strava_activity_id: "999002",
        name: "Май Strava", start_date: "2026-05-12T06:00:00Z", distance_meters: 10000, moving_time_seconds: 3000,
        corrected_distance_meters: null, corrected_moving_time_seconds: null
      }
    ],
    new Set(["i_deleted"]),
    new Set(),
    2026
  );

  assert.equal(summary.totals.dbCount, 3);
  assert.equal(summary.totals.dbMeters, 30500); // учитывает corrected_distance_meters 12500
  assert.equal(summary.totals.matchedCount, 2);
  assert.equal(summary.totals.missingCount, 1);
  assert.equal(summary.totals.conflictCount, 1);
  assert.equal(summary.totals.excludedCount, 1);
  assert.equal(summary.missing[0]!.activityId, "i_jan_new");
  assert.equal(summary.missing[0]!.month, 1);
  assert.equal(summary.conflicts[0]!.activityId, "i_conflict");
  assert.equal(summary.conflicts[0]!.conflictWith?.workoutId, 12);
});

await runTest("olderReviewStartDate respects Yekaterinburg midnight and 10-day window", async () => {
  const { olderReviewStartDate, reviewStartDate } = await import("./lib/review-queue.js");
  // 2026-12-13 18:59:59 UTC = 23:59:59 13 дек в Екатеринбурге -> 3 дня: с 11 дек, 10 дней: с 04 дек
  const beforeMidnight = new Date("2026-12-13T18:59:59.999Z");
  assert.equal(reviewStartDate(beforeMidnight), "2026-12-11");
  assert.equal(olderReviewStartDate(beforeMidnight, 10), "2026-12-04");

  // 2026-12-13 19:00:00 UTC = 00:00:00 14 дек в Екатеринбурге -> 3 дня: с 12 дек, 10 дней: с 05 дек
  const afterMidnight = new Date("2026-12-13T19:00:00.000Z");
  assert.equal(reviewStartDate(afterMidnight), "2026-12-12");
  assert.equal(olderReviewStartDate(afterMidnight, 10), "2026-12-05");
});

await runTest("trainer routes: weekly-focus, watch sync guard and enriched review-queue", async () => {
  const app = Fastify();
  await app.register(jwt, { secret: "test-secret" });
  const { trainerRoutes } = await import("./routes/trainer.js");
  await app.register(trainerRoutes);
  const token = app.jwt.sign({
    id: 5, username: "coach", fullName: "Тренер", avatarUrl: null, role: "trainer", coachId: null
  });
  const headers = { authorization: `Bearer ${token}` };

  const queryMock = mock.method(dbModule.pool, "query", async (sql: string, values?: unknown[]) => {
    if (sql.includes("from users") && sql.includes("where id = $1") && !sql.includes("and coach_id = $2")) {
      return { rows: [{ id: 5, username: "coach", full_name: "Тренер", avatar_url: null, role: "trainer", coach_id: null }] };
    }
    if (sql.includes("select 1 from users where id = $1 and coach_id = $2")) {
      return { rows: Number(values?.[0]) === 21 ? [{ "?column?": 1 }] : [] };
    }
    if (sql.includes("insert into coach_notes") && sql.includes("weekly_focus")) {
      return { rows: [{ weekly_focus: values?.[2], weekly_focus_updated_at: "2027-01-01T10:00:00.000Z" }] };
    }
    if (sql.includes("from intervals_connections where user_id = $1")) {
      return { rows: [] };
    }
    if (sql.includes("from workouts w") && sql.includes("weekly_focus")) {
      // Основная очередь (3 параметров) vs старше 3 дней (4 параметра с limit)
      if ((values?.length ?? 0) === 4) {
        return {
          rows: [{
            id: 77, athlete_id: 21, name: "Пятничный кросс", start_date: new Date("2026-12-26T08:00:00Z"),
            distance_meters: 10000, athlete_name: "Тайга Бегун", athlete_avatar_url: null,
            reply_body: null, reply_at: null, previous_message: null,
            feeling_effort: "normal", feeling_pain: "none",
            coach_note: "Беречь голеностоп", weekly_focus: "35 км спокойно"
          }]
        };
      }
      return {
        rows: [{
          id: 88, athlete_id: 21, name: "Интервалы", start_date: new Date("2026-12-31T08:00:00Z"),
          distance_meters: 12000, athlete_name: "Тайга Бегун", athlete_avatar_url: "/av.png",
          reply_body: "Колено норм", reply_at: new Date("2026-12-31T09:00:00Z"), previous_message: "Как нога?",
          feeling_effort: "hard", feeling_pain: "light",
          coach_note: "Беречь голеностоп", weekly_focus: "35 км спокойно"
        }]
      };
    }
    if (sql.includes("sum(wa.training_load)")) {
      return { rows: [{ user_id: 21, day: "2026-12-31", load: 0 }] };
    }
    if (sql.includes("from unnest($1::int[]) as u(id)")) {
      return { rows: [{ user_id: 21, week_start: new Date("2026-12-28T00:00:00Z"), distance_meters: 24500 }] };
    }
    return { rows: [] };
  });

  try {
    // Чужой спортсмен -> 404
    const forbiddenFocus = await app.inject({
      method: "PUT", url: "/api/trainer/athletes/99/weekly-focus", headers, payload: { body: "План" }
    });
    assert.equal(forbiddenFocus.statusCode, 404);

    // Свой спортсмен -> сохранение с trim
    const okFocus = await app.inject({
      method: "PUT", url: "/api/trainer/athletes/21/weekly-focus", headers, payload: { body: "  35 км спокойно  " }
    });
    assert.equal(okFocus.statusCode, 200);
    assert.equal(okFocus.json().weekly_focus, "35 км спокойно");

    // Синк: чужой -> 404, свой без подключённых часов -> 400
    assert.equal((await app.inject({ method: "POST", url: "/api/trainer/athletes/99/sync", headers })).statusCode, 404);
    assert.equal((await app.inject({ method: "POST", url: "/api/trainer/athletes/21/sync", headers })).statusCode, 400);

    // Очередь разбора с контекстом и списком 4–10 дней
    const queueRes = await app.inject({ method: "GET", url: "/api/trainer/review-queue", headers });
    assert.equal(queueRes.statusCode, 200);
    const payload = queueRes.json();
    assert.deepEqual(payload.workoutIds, [88]);
    assert.equal(payload.replies.length, 1);
    assert.equal(payload.items[0].id, 88);
    assert.equal(payload.items[0].weekly_focus, "35 км спокойно");
    assert.equal(payload.items[0].coach_note, "Беречь голеностоп");
    assert.equal(payload.items[0].week_distance_meters, 24500);
    assert.equal(payload.items[0].feeling_pain, "light");
    assert.equal(payload.olderItems.length, 1);
    assert.equal(payload.olderItems[0].id, 77);
  } finally {
    await app.close();
    queryMock.mock.restore();
  }
});

console.log("All server tests passed.");
