// Запуск через bash scripts/test-review.sh. Тестовые данные и вложения только во временной папке.
import assert from "node:assert/strict";
import { mock } from "node:test";
import { storyLinkRoutes } from "../server/dist/lib/story-links.js";
import { getAthleteYear } from "../server/dist/lib/athlete-year.js";
import fs from "node:fs/promises";
import Fastify from "fastify";
import jwt from "@fastify/jwt";
import cookie from "@fastify/cookie";
import { pool, ensureSchema } from "../server/dist/lib/db.js";
import { adminRoutes } from "../server/dist/routes/admin.js";
import { authRoutes } from "../server/dist/routes/auth.js";
import { trainerRoutes } from "../server/dist/routes/trainer.js";
import { athleteRoutes } from "../server/dist/routes/athlete.js";
import { saveLabFile, flushLabDeletions } from "../server/dist/lib/lab-files.js";
import { addLabEntry } from "../server/dist/lib/health.js";
import { connectIntervalsAccount, syncIntervalsLatestActivities } from "../server/dist/lib/intervals.js";
import { analyzeWorkout, analyzeStaleWorkouts } from "../server/dist/lib/workout-analysis.js";
import { paceZonesFor } from "../server/dist/lib/pace-zones.js";
import { getWorkoutZoneSeconds } from "../server/dist/lib/hr-zones.js";
import { deleteWorkoutCorrection } from "../server/dist/lib/workout-gps-fix.js";
import { saveActivityStreams } from "../server/dist/lib/strava.js";
import { getWeeklyTelegramPreview, getMonthlyTelegramPreview, processPendingTelegramNotifications } from "../server/dist/lib/telegram-notifications.js";
import { getReviewQueue } from "../server/dist/lib/review-queue.js";

assert.match(process.cwd(), /^\/tmp\/runrehab-check\.\w+$/);
assert.equal(process.env.DATABASE_URL, "postgresql://localhost/rr_test?host=" + process.cwd());
const app = Fastify();
const q = async (sql, params) => (await pool.query(sql, params)).rows;
const api = async (id, url, method = "GET", payload, status = 200) => {
  const res = await app.inject({ url, method, payload, headers: { authorization: "Bearer " + app.jwt.sign({ id }) } });
  assert.equal(res.statusCode, status, url + " " + res.body.slice(0, 100));
  return res.headers["content-type"]?.includes("json") ? res.json() : res.body;
};
const calls = [];
const run = { id: "run1", name: "Тренировка", type: "Run", distance: 2000, moving_time: 620,
  elapsed_time: 620, average_speed: 3.2, start_date: new Date(Date.now() - 600000).toISOString() };
const laps = [1, 2].map(id => ({ id, distance: 1000, elapsed_time: 310 }));
const streams = [{ type: "distance", data: [0, 30, 70] }, { type: "time", data: [0, 10, 20] },
  { type: "heartrate", data: [130, 145, 172] }];
let feed = [run], failure = "", retries = 0;
global.fetch = async (url, opts) => {
  const { hostname, pathname } = new URL(url);
  if (hostname === "api.telegram.org") {
    calls.push([pathname.split("/").pop(), opts.body instanceof FormData ? opts.body.get("chat_id") : JSON.parse(opts.body).chat_id]);
    return Response.json({ ok: true });
  }
  assert.equal(hostname, "intervals.icu");
  if (pathname.endsWith("/activities")) return Response.json(feed);
  if (pathname.includes("/run1/")) {
    if (failure === "rate") {
      retries++;
      return new Response("", { status: 429, headers: { "Retry-After": "0" } });
    }
    if (pathname.endsWith("/" + failure)) return new Response("", { status: 503 });
    if (failure === "malformed" && pathname.endsWith("/intervals")) return Response.json({});
    if (failure === "badLap" && pathname.endsWith("/intervals")) return Response.json({ icu_intervals: [{}] });
    if (failure === "wrongId" && pathname.endsWith("/intervals")) return Response.json({ id: "other", icu_intervals: null });
    if (failure === "manual" && pathname.endsWith("/streams")) return Response.json([]);
    if (["manual", "noLaps"].includes(failure) && pathname.endsWith("/intervals")) {
      return Response.json({ id: "run1", analyzed: false, icu_intervals: null, icu_groups: null });
    }
  }
  if (pathname.endsWith("/intervals")) return Response.json({ icu_intervals: failure === "empty" ? [] : laps });
  if (pathname.endsWith("/streams")) return Response.json(streams);
  throw Error(pathname);
};

async function privacy() {
  const settings = body => api(21, "/api/auth/health/settings", "PUT", body);
  await settings({ consent: true, share_coach: true });
  await api(21, "/api/auth/health/cycle/settings", "PUT", { enabled: true, hormonal: true, share_coach: true });
  const date = "2026-07-12";
  await api(21, "/api/auth/health/cycle", "POST", { started_on: date });
  await api(21, "/api/auth/health/supplements", "POST", { name: "Тест", dose: null });
  const lab = { taken_on: date, values: ["first", "second"].map(marker => ({ marker, value: 1, unit: null })) };
  await api(21, "/api/auth/health/labs", "POST", lab);
  const input = { takenOn: date, buffer: Buffer.from("sample"), mime: "application/pdf", title: null, originalName: null };
  await saveLabFile(21, input);
  const own = (await api(21, "/api/auth/health")).lab_files[0].url;
  const path = "/api/trainer/athletes/21/health";
  const shared = await api(11, path);
  assert.equal(shared.labs[0].values.length, 2);
  const link = shared.lab_files[0].url;
  assert.equal(await api(11, link), "sample");
  await api(12, path, "GET", undefined, 404);
  await settings({ share_coach: false });
  await api(11, link, "GET", undefined, 404);
  assert.equal(await api(21, own), "sample");
  const limited = await api(11, path);
  assert.deepEqual(Object.keys(limited.cycle).sort(), ["alert", "day"]);
  assert.deepEqual([limited.labs, limited.lab_files, limited.supplements], [[], [], []]);

  // Имитируем временный отказ диска. Ссылка закрыта даже до успешного удаления.
  const unlink = fs.rm;
  try {
    fs.rm = async () => { throw Object.assign(Error("test"), { code: "TEST_IO" }); };
    await settings({ consent: false });
  } finally { fs.rm = unlink; }
  await api(21, own, "GET", undefined, 404);
  assert.equal((await q("select * from pending_lab_deletions")).length, 1);
  assert.equal((await fs.readdir("server/uploads/labs")).length, 1);
  await flushLabDeletions();
  assert.deepEqual(await fs.readdir("server/uploads/labs"), []);
  assert.deepEqual(await q("select * from pending_lab_deletions"), []);
  for (const table of ["lab_files", "lab_results", "cycle_periods", "supplements"]) {
    assert.deepEqual(await q("select * from " + table), []);
  }
  await assert.rejects(addLabEntry(21, lab), { statusCode: 403 });
  await assert.rejects(saveLabFile(21, input), { statusCode: 403 });
  assert.deepEqual(await fs.readdir("server/uploads/labs"), []);
  const fresh = await settings({ consent: true });
  assert.equal(fresh.share_coach || fresh.cycle.share_coach || fresh.cycle.hormonal, false);
  // Две параллельные операции обязаны завершиться без оставшихся результатов.
  await Promise.all([settings({ consent: false }), addLabEntry(21, lab).catch(e => assert.equal(e.statusCode, 403))]);
  assert.deepEqual(await q("select id from lab_results where user_id=21"), []);
  await q("update users set health_consent_at=now() where id=22");
  await saveLabFile(22, input);
  await q("delete from users where id=22");
  await flushLabDeletions();
  assert.deepEqual(await fs.readdir("server/uploads/labs"), []);
  console.log("PASS health permissions, revoke, retry after disk failure, account deletion");
}

async function importRuns() {
  await connectIntervalsAccount(21, "i21", "demo");
  const sync = () => syncIntervalsLatestActivities(21, { forceDeep: true });
  const snapshot = () => q(`select w.id,w.name,s.time_stream,s.fetched_at,ic.last_synced_at,
    (select array_agg(id order by id) from workout_laps where workout_id=w.id) as laps
    from workouts w join workout_streams s on s.workout_id=w.id
    join intervals_connections ic on ic.user_id=w.user_id where w.source_activity_id='run1'`);
  failure = "manual";
  assert.equal((await sync()).imported, 1);
  assert.deepEqual((await snapshot())[0].time_stream, []);
  failure = "noLaps";
  assert.equal((await sync()).imported, 0);
  const [unsegmented] = await snapshot();
  assert.equal(unsegmented.laps, null);
  assert.deepEqual(unsegmented.time_stream, [0, 10, 20]);
  failure = "";
  assert.equal((await sync()).imported, 0);
  const before = await snapshot();
  assert.equal(before[0].laps.length, 2);
  const second = { ...run, id: "run2", start_date: new Date(Date.now() - 300000).toISOString() };
  feed = [{ ...run, name: "Изменено" }, second];
  for (failure of ["rate", "intervals", "streams", "malformed", "badLap", "wrongId"]) {
    await assert.rejects(sync(), /INTERVALS_/);
    assert.deepEqual(await snapshot(), before);
    if (failure === "rate") assert.equal(retries, 8);
  }
  assert.equal((await q("select id from workouts")).length, 2);
  failure = "manual";
  const recovered = await sync();
  assert.equal(recovered.imported, 0);
  const [after] = await snapshot();
  assert.deepEqual(after.laps, before[0].laps);
  assert.deepEqual(after.time_stream, before[0].time_stream);
  const [connection] = await q("select last_deep_synced_at, last_sync_error from intervals_connections where user_id=21");
  assert.equal(connection.last_sync_error, null);
  assert.equal(connection.last_deep_synced_at.toISOString(), recovered.finishedAt);
  assert.equal(after.last_synced_at.toISOString(), recovered.finishedAt);
  console.log("PASS deep sync with explicit null laps, with and without streams, previous laps preserved");
  const updated = await snapshot();
  // Сбой записи после обновления кругов должен откатить всю тренировку.
  await q("alter table workout_streams add constraint simulated_failure check (false) not valid");
  failure = "";
  await assert.rejects(sync(), /simulated_failure/);
  assert.deepEqual(await snapshot(), updated);
  await q("alter table workout_streams drop constraint simulated_failure");
  assert.equal((await sync()).imported, 0);
  assert.equal((await snapshot())[0].name, "Изменено");
  failure = "empty";
  await sync();
  assert.equal((await snapshot())[0].laps, null);
  failure = "";
  await sync();
  assert.equal((await snapshot())[0].laps.length, 2);
  assert.equal((await q("select id from telegram_notification_jobs")).length, 2);
  console.log("PASS import 429, 503, malformed/empty responses, rollback, recovery without duplicates");
  return Number(before[0].id);
}

async function notifications(id) {
  await q(`insert into telegram_notification_jobs (workout_id,coach_user_id,kind,created_at)
    values ($1,12,'new_workout',now()-interval '1 hour')`, [id]);
  const result = await processPendingTelegramNotifications();
  assert.equal(result.delivered, 2);
  assert.deepEqual(calls, [["sendPhoto", "111"], ["sendPhoto", "111"]]);
  await q("update users set telegram_notifications_enabled=true where id=12");
  assert.equal((await processPendingTelegramNotifications()).processed, 0);
  assert.equal(calls.length, 2);
  console.log("PASS notification queue skips ineligible recipients, no duplicates (mock Telegram)");
}

async function zones(id) {
  const personal = () => getWorkoutZoneSeconds([id]).then(m => m.get(id));
  await q("update users set hr_lthr_coach = 160 where id=21");
  await q("update workouts set start_date='2026-12-11T12:00:00Z' where user_id=21");
  await q("delete from workout_streams where workout_id in (select id from workouts where user_id=21)");
  assert.deepEqual(await personal(), [0, 0, 0, 0, 0]);
  const time = Array.from({ length: 91 }, (_, i) => i);
  const recorded = { time, distance: time.map(t => 3*t), heartrate: time.map(() => 159),
    cadence: [], altitude: [], velocity_smooth: [], latlng: [] };
  await saveActivityStreams(id, recorded);
  assert.deepEqual(await personal(), [0, 0, 0, 90, 0]);
  const trimmed = { ...recorded, time: time.slice(0, 61), heartrate: time.slice(0, 61).map(() => 160) };
  await q(`insert into workout_corrections(workout_id,kind,created_by_user_id,corrected_streams)
    values ($1,'gps_autofix',11,$2)`, [id, JSON.stringify(trimmed)]);
  assert.deepEqual(await personal(), [0, 0, 0, 0, 60]);
  for (const preview of [getWeeklyTelegramPreview, getMonthlyTelegramPreview]) {
    const report = (await preview(11, "2026-12-11")).reports[0];
    assert.deepEqual(report.zonePercentages[4], { label: "160+", percent: 100 });
  }
  await deleteWorkoutCorrection(id);
  assert.deepEqual(await personal(), [0, 0, 0, 90, 0]);
  console.log("PASS personal HR zones, late streams, correction, week/month previews and restore");
}

async function calendar() {
  const starts = ["2026-12-11T18:59:59Z", "2026-12-11T19:00:00Z", "2026-12-13T18:59:59Z", "2026-12-13T19:00:00Z"];
  const inserted = await q(`insert into workouts(user_id,source,source_activity_id,name,sport_type,
    start_date,distance_meters,moving_time_seconds,elapsed_time_seconds)
    select 21,'intervals','day-'||n,'Граница суток','Run',t,n*1000,300,300
    from unnest($1::timestamptz[]) with ordinality as x(t,n) returning id`, [starts]);
  const ids = inserted.map(w => w.id);
  const queued = async now => (await getReviewQueue(11, new Date(now))).map(w => w.id).filter(id => ids.includes(id));
  assert.deepEqual(await queued(starts[2]), ids.slice(0, 3));
  assert.deepEqual(await queued(starts[3]), ids.slice(1));
  assert.equal((await getWeeklyTelegramPreview(11, "2026-12-14")).reports[0].totalDistanceMeters, 4000);
  await q("delete from workouts where id = any($1::int[])", [ids]);
  await q("update workouts set start_date=date_trunc('week', now()) - interval '1 second'");
  const dash = () => api(21, "/api/athlete/dashboard");
  const empty = await dash();
  assert.equal(empty.highlights.weeklyDistances.at(-1), 0);
  assert.equal(empty.stats.week.workout_count, 0);
  assert.equal(empty.highlights.weeklyDistances.at(-2), 4000);
  await q("update workouts set start_date=date_trunc('week',now()) where source_activity_id='run1'");
  const monday = await dash();
  assert.equal(monday.highlights.weekDays[0], 2000);
  assert.equal(monday.highlights.weeklyDistances.at(-1), 2000);
  assert.equal(monday.stats.week.workout_count, 1);
  console.log("PASS club midnight, Friday drops from review, new week starts empty and counts Monday");
}

async function routeEdits() {
  const [{ id }] = await q(`insert into workouts(user_id,source,source_activity_id,name,sport_type,start_date,
    distance_meters,moving_time_seconds,elapsed_time_seconds,average_speed,average_heartrate,max_heartrate)
    values (21,'intervals','route','Проверка трека','Run',now(),3000,750,750,4,150,180) returning id`);
  await q(`insert into workout_laps(workout_id,strava_lap_id,distance_meters,elapsed_time_seconds,average_speed,start_index,end_index)
    select $1,n,1000,250,4,(n-1)*250,n*250 from generate_series(1,3) as n`, [id]);
  const time = Array.from({ length: 751 }, (_, i) => i);
  const latlng = time.map(i => [54 + i / 30000, 55 + i / 60000]);
  const stream = { time, distance: time.map(t => 4*t), heartrate: time.map(t => t < 125 || t > 625 ? 180 : 145),
    cadence: [], velocity_smooth: [], altitude: time.map(t => 500 - Math.abs(t-250)), latlng };
  const total = a => a.reduce((s,n) => s+n, 0);
  const pace = async () => total(await paceZonesFor([id], 260));
  assert.equal(await pace(), 0);
  await saveActivityStreams(id, stream);
  const path = "/api/trainer/workouts/" + id;
  const check = async (start, end, lapMeters) => {
    const view = await api(21, "/api/athlete/workouts/" + id);
    const latest = (await api(21, "/api/athlete/dashboard")).highlights.latestWorkout;
    assert.equal(latest.id, id);
    const feeds = await Promise.all([api(11, "/api/trainer/feed"), api(21, "/api/athlete/feed")]);
    for (const card of [latest, ...feeds.map(({feed}) => feed.find(item => item.id === id))]) {
      assert.equal(card.distance_meters, (end - start)*4);
      assert.deepEqual(card.route[0], latlng[start]);
      assert.deepEqual(card.route.at(-1), latlng[end]);
    }
    const from = new Date(Date.now() - 86400000).toISOString();
    const to = new Date(Date.now() + 86400000).toISOString();
    const period = await api(11, `/api/trainer/runs?from=${from}&to=${to}&athlete=21`);
    const listed = period.runs.find(run => run.id === id);
    assert.equal(listed.average_heartrate, start ? 145 : 150);
    assert.deepEqual(view.streams.latlng, latlng.slice(start, end + 1));
    assert.deepEqual(view.laps.map(lap => lap.distance_meters), lapMeters);
    assert.equal(total((await getWorkoutZoneSeconds([id])).get(id)), end-start);
    assert.equal(await pace(), end-start-1);
  };
  await check(0, 750, [1000,1000,1000]);
  await analyzeWorkout(id);
  const load = async () => Number((await q("select training_load from workout_analysis where workout_id=$1", [id]))[0].training_load);
  const original = await load();
  const trim = async (startKm, endKm) => {
    const body = { startKm, endKm };
    const { preview } = await api(11, path + "/trim/preview", "POST", body);
    const applied = await api(11, path + "/trim/apply", "POST", body);
    assert.equal(preview.after.distance_meters, applied.workout.distance_meters);
    assert.equal(preview.splitCount, applied.laps.length);
  };
  await trim(0.5, 2.5);
  await check(125, 625, [500,1000,500]);
  const first = await load();
  await q("update workout_analysis set training_load=999, analysis_version=2 where workout_id=$1", [id]);
  assert.equal((await analyzeStaleWorkouts(null, true)).analyzed, 1);
  assert.equal(await load(), first);
  assert.equal((await analyzeStaleWorkouts(null, true)).analyzed, 0);
  await trim(0.25, 1.75);
  await check(188, 562, [248,1000,248]);
  const second = await load();
  await api(11, path + "/gps-fix", "DELETE");
  await check(0, 750, [1000,1000,1000]);
  assert.equal(await load(), original);
  assert.deepEqual([original, first, second], [45.8, 25, 18.7]);
  console.log("PASS two trims and restore, lap boundaries, both feeds, home, HR, pace and training load");

  // Один скачок GPS внутри второго круга. Остальные круги должны сохранить границы часов.
  await saveActivityStreams(id, { ...stream, distance: stream.distance.map((d,i) => i >= 375 ? d+400 : d) });
  await q("update workouts set distance_meters=3400 where id=$1", [id]);
  const fixed = await api(11, path + "/gps-fix/apply", "POST");
  assert.equal(fixed.laps.length, 3);
  assert.ok(fixed.laps[1].distance_meters < 1000 && fixed.laps[1].distance_meters > 950);
  await trim(0.5, 2.5);
  const trimmed = await api(21, "/api/athlete/workouts/" + id);
  assert.deepEqual(trimmed.laps.map(lap => lap.id), fixed.laps.map(lap => lap.id));
  assert.equal(trimmed.laps[0].distance_meters, 500);
  assert.equal(trimmed.laps[1].distance_meters, fixed.laps[1].distance_meters);
  assert.equal(trimmed.laps[0].elevation_gain, 125);
  assert.ok(trimmed.laps[1].elevation_gain < 0);
  assert.equal(trimmed.laps[2].end_index, trimmed.streams.time.length - 1);
  console.log("PASS GPS spike cleanup then trim preserves indexed laps and signed height changes");

  await api(11, path + "/gps-fix", "DELETE");
  await q("update workouts set distance_meters=3000 where id=$1", [id]);
  await saveActivityStreams(id, { ...stream, heartrate: time.map(t => t < 100 ? 175 : 0) });
  await trim(0.5, 2.5);
  const dashboard = await api(21, "/api/athlete/dashboard");
  assert.equal(dashboard.highlights.latestWorkout.average_heartrate, null);
  for (const [user, role] of [[11, "trainer"], [21, "athlete"]]) {
    const { feed } = await api(user, "/api/" + role + "/feed");
    assert.equal(feed.find(card => card.id === id).average_heartrate, null);
  }
  assert.equal((await q("select training_load from workout_analysis where workout_id=$1", [id]))[0].training_load, null);
  assert.equal(total((await getWorkoutZoneSeconds([id])).get(id)), 0);
  console.log("PASS no pulse or load if all measurements were trimmed away");
}

async function yearStories() {
  await q(`insert into users(id,username,full_name,role,password_hash,coach_id)
    values (25,'winter','Анна Бегунова','athlete','test',11),(26,'empty','Нет пробежек','athlete','test',11)`);
  await q(`insert into workouts(user_id,source,source_activity_id,name,sport_type,
           start_date,distance_meters,moving_time_seconds,elapsed_time_seconds)
    values (25,'intervals','before','Декабрь','Run','2023-12-31 18:59:59Z',9000,3000,3000),
           (25,'intervals','spring','Март','Run','2024-02-29 19:00Z',3000,930,930),
           (25,'intervals','winter','Декабрь','Run','2024-12-31 18:59:59Z',5000,1500,1500),
           (25,'intervals','after','Январь','Run','2024-12-31 19:00Z',1000,310,310)`);
  await q(`insert into workout_corrections(workout_id,kind,created_by_user_id,corrected_distance_meters,corrected_moving_time_seconds)
    select id,'gps_autofix',11,2000,600 from workouts where source_activity_id='spring'`);
  const summary = await getAthleteYear(25, "2024");
  assert.deepEqual(summary.monthlyMeters, [0,0,2000,0,0,0,0,0,0,0,0,5000]);
  assert.equal(summary.period, "1 марта – 31 декабря");
  assert.equal(summary.distanceMeters, 7000);
  assert.equal(summary.movingTimeSeconds, 2100);
  assert.equal(summary.workoutCount, 2);
  const png = async (url, id) => {
    const headers = id ? { authorization: "Bearer " + app.jwt.sign({ id }) } : {};
    const res = await app.inject({ url, headers });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["content-type"], "image/png");
    assert.equal(res.rawPayload.readUInt32BE(16), 1080);
    assert.equal(res.rawPayload.readUInt32BE(20), 1920);
    return res.rawPayload;
  };
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2025-01-15T12:00Z") });
  try {
    const dashboard = await api(25, "/api/athlete/dashboard");
    assert.equal(dashboard.yearSummary.year, "2024");
    assert.equal(dashboard.yearSummary.distanceMeters, 7000);
    assert.equal(dashboard.monthSummary.distanceMeters, 5000);
    assert.equal((await api(26, "/api/athlete/dashboard")).yearSummary, null);
    await api(26, "/api/athlete/years/2024/story-link", "GET", undefined, 404);
    await api(25, "/api/athlete/years/2025/story.png", "GET", undefined, 404);
    for (const period of ["years/2024", "months/2024-12"]) {
      const base = "/api/athlete/" + period;
      const direct = await png(base + "/story.png", 25);
      const { url } = await api(25, base + "/story-link");
      const link = new URL(url);
      const signed = await png(link.pathname + link.search);
      assert.ok(direct.equals(signed));
    }
    mock.timers.setTime(Date.parse("2025-01-15T19:00Z"));
    assert.equal((await api(25, "/api/athlete/dashboard")).yearSummary, null);
    await api(25, "/api/athlete/years/2024/story.png", "GET", undefined, 404);
  } finally { mock.timers.reset(); }
  console.log("PASS winter and year PNG, signed Telegram links, partial archive, corrections and season end");
}

async function longPeriod() {
  await q(`insert into workouts(user_id,source,source_activity_id,name,sport_type,
    start_date,distance_meters,moving_time_seconds,elapsed_time_seconds)
    select 21,'intervals','period-'||n,'Длинный список','Run',
           '2020-01-01T00:00:00Z'::timestamptz + n*interval '1 hour',1000,300,300
    from generate_series(1,301) as n`);
  const { runs } = await api(11, "/api/trainer/runs?from=2020-01-01T00:00:00Z&to=2020-02-01T00:00:00Z");
  assert.equal(new Set(runs.map(r => r.id)).size, 301);
  assert.equal(runs.reduce((sum,r) => sum + r.distance_meters,0), 301000);
  console.log("PASS period includes all 301 runs without losing the last kilometre");
}

async function athleteReportPreview() {
  // При запуске сразу после полуночи обе импортированные пробежки могут оказаться в прошлом периоде.
  await q("update workouts set start_date=now() where source_activity_id='run2'");
  const admin = (await q("select id from users where role='admin'"))[0].id;
  const before = calls.length;
  const path = "/api/admin/athletes/21/telegram/";
  const body = { period: "current" };
  for (const kind of ["weekly", "monthly"]) {
    const preview = await api(admin, path + kind + "-preview", "POST", body);
    assert.equal(preview.coachName, "Тренер");
    assert.ok(preview.report.workoutCount > 0);
    assert.equal(preview.canSend, true);
    assert.equal(calls.length, before);
    await q("update users set telegram_chat_id='333' where id=11");
    await api(admin, path + kind + "-send", "POST", { ...body, revision: preview.revision }, 409);
    await q("update users set telegram_chat_id='111' where id=11");
    assert.equal(calls.length, before);
  }
  const { revision } = await api(admin, path + "weekly-preview", "POST", body);
  await api(admin, path + "weekly-send", "POST", { ...body, revision });
  assert.deepEqual(calls.slice(before), [["sendPhoto", "111"]]);
  console.log("PASS preview sends nothing, changed chat blocks delivery, confirmed report goes to mock coach");
}

async function review(id) {
  const queued = async () => (await api(11, "/api/trainer/review-queue")).workoutIds.includes(id);
  const comment = (who, channel) => api(who, "/api/" + (who === 11 ? "trainer" : "athlete") +
    "/workouts/" + id + "/comments", "POST", { body: "Тест", channel });
  assert.equal(await queued(), true);
  await comment(11, "club");
  assert.equal(await queued(), true);
  await comment(11, "coach");
  assert.equal(await queued(), false);
  await comment(21, "coach");
  assert.equal(await queued(), true);
  await api(11, "/api/trainer/review-queue/" + id + "/skip", "POST");
  assert.equal(await queued(), false);
  await comment(21, "coach");
  assert.equal(await queued(), true);
  const now = new Date("2026-12-13T19:00:00Z");
  await q("update workouts set start_date='2026-12-11T19:00:00Z' where id=$1", [id]);
  assert.ok((await getReviewQueue(11, now)).some(w => w.id === id));
  await q("update workouts set start_date=start_date-interval '1 second' where id=$1", [id]);
  assert.ok(!(await getReviewQueue(11, now)).some(w => w.id === id));
  console.log("PASS review 3 club days, public/private reply, skip and reopen");
}

async function coachUx() {
  // Задание на неделю, заметка, ростер, триаж внимания, очередь 4–10 дней и синк часов тренером
  await api(12, "/api/trainer/athletes/21/weekly-focus", "PUT", { body: "Чужой" }, 404);
  await api(12, "/api/trainer/athletes/21/sync", "POST", undefined, 404);

  const savedFocus = await api(11, "/api/trainer/athletes/21/weekly-focus", "PUT", {
    body: "  35 км спокойно, вторник 5×1000 по 4:15  "
  });
  assert.equal(savedFocus.weekly_focus, "35 км спокойно, вторник 5×1000 по 4:15");
  await api(11, "/api/trainer/athletes/21/note", "PUT", { body: "Беречь левый ахилл" });

  const state = await api(11, "/api/trainer/athletes/21/state");
  assert.equal(state.weekly_focus, "35 км спокойно, вторник 5×1000 по 4:15");
  assert.equal(state.note, "Беречь левый ахилл");
  assert.ok(Array.isArray(state.roster) && state.roster.some((r) => r.id === 21));

  // У спортсмена на главной видно задание, а после очистки — null
  const athleteDash = await api(21, "/api/athlete/dashboard");
  assert.equal(athleteDash.highlights.weeklyFocus.body, "35 км спокойно, вторник 5×1000 по 4:15");

  // Свежая пробежка с болью + пробежка 5-дневной давности без разбора
  const [{ id: painRunId }] = await q(
    `insert into workouts(user_id,source,source_activity_id,name,sport_type,start_date,distance_meters,moving_time_seconds,elapsed_time_seconds)
     values (21,'intervals','ux-pain','Темповая','Run',now()-interval '2 hours',8000,2400,2400) returning id`
  );
  await q(`insert into workout_feelings(workout_id,user_id,effort,pain) values ($1,21,'hard','light')`, [painRunId]);

  const [{ id: olderRunId }] = await q(
    `insert into workouts(user_id,source,source_activity_id,name,sport_type,start_date,distance_meters,moving_time_seconds,elapsed_time_seconds)
     values (21,'intervals','ux-older','Кросс в пятницу','Run',now()-interval '5 days',10000,3100,3100) returning id`
  );

  const trainerDash = await api(11, "/api/trainer/dashboard");
  assert.ok(trainerDash.attention.some((a) => a.workout_id === painRunId && a.kind === "pain"));
  assert.ok(trainerDash.feedback.olderPendingCount >= 1);

  const queueRes = await api(11, "/api/trainer/review-queue");
  const painItem = queueRes.items.find((item) => item.id === painRunId);
  assert.ok(painItem);
  assert.equal(painItem.weekly_focus, "35 км спокойно, вторник 5×1000 по 4:15");
  assert.equal(painItem.coach_note, "Беречь левый ахилл");
  assert.equal(painItem.feeling_pain, "light");
  assert.ok(queueRes.olderItems.some((item) => item.id === olderRunId));

  // Статусы пробежек в карточке спортсмена + ручной синк тренером
  const profileBefore = await api(11, "/api/trainer/athletes/21");
  const listedPain = profileBefore.workouts.find((w) => w.id === painRunId);
  assert.equal(listedPain.has_feedback, false);
  assert.equal(listedPain.feeling_pain, "light");

  await api(11, "/api/trainer/review-queue/" + painRunId + "/skip", "POST");
  const profileAfter = await api(11, "/api/trainer/athletes/21");
  assert.equal(profileAfter.workouts.find((w) => w.id === painRunId).has_feedback, true);

  const syncRes = await api(11, "/api/trainer/athletes/21/sync", "POST");
  assert.equal(syncRes.ok, true);

  await api(11, "/api/trainer/athletes/21/weekly-focus", "PUT", { body: "   " });
  const clearedDash = await api(21, "/api/athlete/dashboard");
  assert.equal(clearedDash.highlights.weeklyFocus, null);

  await q("delete from workouts where id = any($1::int[])", [[painRunId, olderRunId]]);
  console.log("PASS coach UX triage, weekly focus, athlete statuses, 4-10d queue and trainer watch sync");
}

try {
  await ensureSchema();
  await ensureSchema();
  await app.register(cookie);
  await app.register(jwt, { secret: process.env.JWT_SECRET });
  for (const routes of [authRoutes, trainerRoutes, athleteRoutes, adminRoutes, storyLinkRoutes]) await app.register(routes);
  await q(`insert into users(id,username,full_name,role,password_hash,telegram_notifications_enabled,telegram_chat_id)
    values (11,'coach','Тренер','trainer','test',true,'111'),(12,'other','Другой','trainer','test',false,'222')`);
  await q(`insert into users(id,username,full_name,role,password_hash,coach_id)
    values (21,'runner','Бегун','athlete','test',11),(22,'tmp','Временный','athlete','test',11)`);
  await privacy();
  const id = await importRuns();
  await notifications(id);
  await athleteReportPreview();
  await review(id);
  await coachUx();
  await zones(id);
  await calendar();
  await routeEdits();
  await longPeriod();
  await yearStories();
  await api(21, "/api/auth/health/settings", "PUT", { consent: true });
  await saveLabFile(21, { takenOn: "2026-07-12", buffer: Buffer.from("backup-sample"),
    mime: "application/pdf", title: null, originalName: null });
} finally {
  await app.close();
  await pool.end();
}
