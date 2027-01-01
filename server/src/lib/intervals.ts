import { FastifyBaseLogger } from "fastify";
import type pg from "pg";

import { pool } from "./db.js";
import { addStravaEvent } from "./strava-events.js";
import { enqueueNewWorkoutTelegramNotification } from "./telegram-notifications.js";
import {
  encryptToken,
  decryptToken,
  getStoredActivityStreams,
  saveActivityStreams,
  applyLapElevationChanges,
  parseLatLngStream,
  type ActivityStreams
} from "./strava.js";
import { analyzeWorkout } from "./workout-analysis.js";
import {
  buildAthleteCadenceProfile,
  buildGpsFixPreview,
  getActiveWorkoutCorrection,
  upsertWorkoutCorrection
} from "./workout-gps-fix.js";
import { config } from "../config.js";

// Средняя скорость выше этой (≈3:02/км) для беговой тренировки нереальна —
// признак GPS-сбоя с завышением дистанции. Дешёвый пред-фильтр перед авто-фиксом.
const AUTOFIX_SUSPECT_SPEED_MPS = 5.5;

const INTERVALS_API_BASE = "https://intervals.icu/api/v1";
const INTERVALS_SYNC_LOCK_NAMESPACE = 4272;
const SYNC_LOOKBACK_MS = 36 * 60 * 60 * 1000;
const DEEP_SYNC_DAYS = 30;
const DEEP_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
// Первая синхронизация нового спортсмена берёт всё с этой даты: раньше было
// окно 90 дней, и у подключённых в октябре терялось начало июля (дыра между
// Strava-архивом и intervals.icu).
// Вся история до этой даты уже в БД (Strava-архив по 30.06.2026 включительно).
// Раньше неё не ходим ни первым, ни глубоким синком: у активностей intervals.icu,
// залитых не через Strava, нет strava_id — дедупу не за что зацепиться, и старый
// период импортируется дублями (случилось у Алёны и Кирилла 13.07.2026).
const SYNC_FLOOR = new Date("2026-07-01T00:00:00Z");
const RUN_TYPES = new Set(["run", "trailrun", "virtualrun"]);

export type IntervalsActivity = {
  id: string;
  strava_id: string | null;
  type: string | null;
  name: string | null;
  start_date: string;
  distance: number | null;
  moving_time: number | null;
  elapsed_time: number | null;
  total_elevation_gain: number | null;
  average_speed: number | null;
  average_heartrate: number | null;
  max_heartrate: number | null;
  // считаются intervals.icu из данных часов, профиль атлета не нужен
  gap: number | null;
  average_cadence: number | null;
  average_stride: number | null;
  icu_training_load: number | null;
  device_name: string | null;
  calories?: number | null;
};

type IntervalsLap = {
  id: number | null;
  label: string | null;
  distance: number | null;
  elapsed_time: number | null;
  average_speed: number | null;
  average_heartrate: number | null;
  total_elevation_gain: number | null;
  start_index: number | null;
  end_index: number | null;
};

type StreamEntry = {
  type: string;
  data: unknown[] | null;
  // для latlng intervals.icu кладет широты в data, долготы в data2
  data2?: unknown[] | null;
};

// В паузах записи (и на старте, пока часы не поймали каденс/пульс) intervals.icu
// кладёт в поток null. Строгий parseNumberStream выбрасывал ВЕСЬ стрим из-за одного
// null — так терялся каденс у COROS (нулей много в начале). Заменяем null→0,
// сохраняя длину/выравнивание по индексам; downstream трактует 0 как «нет значения».
function parseLenientNumberStream(values: unknown[] | undefined) {
  if (!Array.isArray(values)) {
    return [];
  }
  return values.map((value) => (typeof value === "number" && Number.isFinite(value) ? value : 0));
}

// distance/time/altitude приходят с null по тем же причинам, но для них null — не 0:
// это накопительные потоки и уровень высоты, ноль сделал бы обрыв и гигантский скачок
// назад. Строгий parseNumberStream выбрасывал их целиком — у Suunto (150 null из 3200
// точек: пауза + первые секунды до захвата спутников) так терялся ВЕСЬ distance_stream,
// из-за чего анализ давал stream_too_short, а GPS-фикс не запускался вовсе (ему нужен
// distance). Заполняем дырки линейной интерполяцией между соседними известными точками
// (по краям — ближайшим известным значением), длина и выравнивание сохраняются.
export function parseInterpolatedNumberStream(values: unknown[] | undefined) {
  if (!Array.isArray(values)) {
    return [];
  }

  const parsed = values.map((value) =>
    typeof value === "number" && Number.isFinite(value) ? value : null
  );
  const knownIndexes: number[] = [];
  parsed.forEach((value, index) => {
    if (value !== null) {
      knownIndexes.push(index);
    }
  });
  if (!knownIndexes.length) {
    return [];
  }

  const filled: number[] = new Array(parsed.length);
  let cursor = 0;
  for (let index = 0; index < parsed.length; index += 1) {
    const value = parsed[index];
    if (value !== null) {
      filled[index] = value;
      continue;
    }
    while (cursor < knownIndexes.length && knownIndexes[cursor]! < index) {
      cursor += 1;
    }
    const nextIndex = knownIndexes[cursor];
    const previousIndex = cursor > 0 ? knownIndexes[cursor - 1] : undefined;
    if (previousIndex === undefined) {
      filled[index] = parsed[nextIndex!]!;
      continue;
    }
    if (nextIndex === undefined) {
      filled[index] = parsed[previousIndex]!;
      continue;
    }
    const ratio = (index - previousIndex) / (nextIndex - previousIndex);
    filled[index] = parsed[previousIndex]! + (parsed[nextIndex]! - parsed[previousIndex]!) * ratio;
  }

  return filled;
}

// intervals.icu подставляет в название сводку по кругам, посчитанную из данных часов:
// при GPS-сбое туда попадает мусор вида «8 x 100м @ 241.9 км/ч 0'14 мин/км». Тренировку
// пересчитает GPS-фикс, а название так и осталось бы кричать про 242 км/ч, поэтому
// проверяем зашитые в него скорость и темп на правдоподобие и выкидываем нереальные.
const MAX_REALISTIC_RUN_SPEED_KMH = 32;
const MIN_REALISTIC_RUN_PACE_SECONDS = 120;
const FALLBACK_ACTIVITY_NAME = "Тренировка";

export function sanitizeActivityName(rawName: string | null | undefined) {
  const name = (rawName ?? "").trim();
  if (!name) {
    return FALLBACK_ACTIVITY_NAME;
  }

  for (const match of name.matchAll(/([\d]+[.,]?\d*)\s*(?:км\/ч|km\/h|kph)/gi)) {
    const speed = Number(match[1]!.replace(",", "."));
    if (Number.isFinite(speed) && speed > MAX_REALISTIC_RUN_SPEED_KMH) {
      return FALLBACK_ACTIVITY_NAME;
    }
  }

  for (const match of name.matchAll(/(\d+)['′:](\d{2})\s*(?:мин\/км|min\/km)/gi)) {
    const paceSeconds = Number(match[1]) * 60 + Number(match[2]);
    if (paceSeconds > 0 && paceSeconds < MIN_REALISTIC_RUN_PACE_SECONDS) {
      return FALLBACK_ACTIVITY_NAME;
    }
  }

  return name;
}

export function zipLatLng(entry: StreamEntry | undefined) {
  const lats = entry?.data;
  const lngs = entry?.data2;
  if (!Array.isArray(lats) || !Array.isArray(lngs) || lats.length !== lngs.length) {
    return [] as Array<[number, number]>;
  }

  // Точки без координат (пауза, потеря спутников) раньше просто выбрасывались — поток
  // становился короче остальных и СМЕЩАЛСЯ по индексам (у Suunto 695 дырок из 3206),
  // а по индексам с ним сверяются и GPS-фикс, и подсветка кругов. Держим последнюю
  // известную точку (в паузе спортсмен и правда стоит на месте), в начале — первую
  // известную: длина совпадает с остальными потоками, ложного перемещения нет.
  const pairs: Array<[number, number]> = new Array(lats.length);
  let lastKnown: [number, number] | null = null;
  let firstKnownIndex = -1;
  for (let i = 0; i < lats.length; i += 1) {
    const lat = lats[i];
    const lng = lngs[i];
    if (typeof lat === "number" && Number.isFinite(lat) && typeof lng === "number" && Number.isFinite(lng)) {
      lastKnown = [lat, lng];
      if (firstKnownIndex < 0) {
        firstKnownIndex = i;
      }
    }
    if (!lastKnown) {
      continue;
    }
    pairs[i] = lastKnown;
  }

  if (!lastKnown) {
    return [] as Array<[number, number]>;
  }
  for (let i = 0; i < firstKnownIndex; i += 1) {
    pairs[i] = pairs[firstKnownIndex]!;
  }
  return pairs;
}

export type IntervalsSyncResult =
  | { synced: false; reason: "already_running" | "not_connected" }
  | { synced: true; imported: number; startedAt: string; finishedAt: string };

function buildAuthHeader(apiKey: string) {
  return `Basic ${Buffer.from(`API_KEY:${apiKey}`).toString("base64")}`;
}

export function normalizeIcuAthleteId(raw: string) {
  const trimmed = raw.trim();
  return /^\d+$/.test(trimmed) ? `i${trimmed}` : trimmed;
}

// intervals.icu режет частые запросы 429-м, а глубокий проход по атлету — это два
// запроса на тренировку. Раньше упёршийся в лимит запрос потоков просто возвращал
// null, и тренировка молча оставалась со старыми (или пустыми) стримами — так у Тайги
// накопились 18 тренировок без высоты. Ждём и повторяем: Retry-After, если он есть.
const RATE_LIMIT_RETRY_DELAYS_MS = [3000, 9000, 20000];
const MAX_RETRY_AFTER_MS = 30000;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(response: Response) {
  const header = response.headers.get("retry-after");
  if (!header) {
    return null;
  }
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  }
  const until = Date.parse(header);
  return Number.isFinite(until) ? Math.min(Math.max(until - Date.now(), 0), MAX_RETRY_AFTER_MS) : null;
}

async function intervalsFetch(apiKey: string, path: string) {
  let response = await fetch(`${INTERVALS_API_BASE}${path}`, {
    headers: { Authorization: buildAuthHeader(apiKey) }
  });

  for (const fallbackDelayMs of RATE_LIMIT_RETRY_DELAYS_MS) {
    if (response.status !== 429) {
      return response;
    }
    await sleep(parseRetryAfterMs(response) ?? fallbackDelayMs);
    response = await fetch(`${INTERVALS_API_BASE}${path}`, {
      headers: { Authorization: buildAuthHeader(apiKey) }
    });
  }

  return response;
}

export async function verifyIntervalsCredentials(icuAthleteId: string, apiKey: string) {
  const response = await intervalsFetch(apiKey, `/athlete/${encodeURIComponent(icuAthleteId)}`);
  if (!response.ok) {
    const body = (await response.text()).slice(0, 300);
    return {
      ok: false as const,
      status: response.status,
      message: `INTERVALS_AUTH_FAILED status=${response.status} body=${body}`
    };
  }
  const athlete = (await response.json()) as { id?: string; name?: string };
  return { ok: true as const, athleteName: athlete.name ?? null };
}

export async function connectIntervalsAccount(userId: number, icuAthleteId: string, apiKey: string) {
  await pool.query(
    `
      insert into intervals_connections (user_id, icu_athlete_id, api_key, connected_at)
      values ($1, $2, $3, now())
      on conflict (user_id) do update
      set icu_athlete_id = excluded.icu_athlete_id,
          api_key = excluded.api_key,
          connected_at = now(),
          last_synced_at = null,
          last_deep_synced_at = null,
          sync_started_at = null,
          last_sync_error = null
    `,
    [userId, icuAthleteId, encryptToken(apiKey)]
  );
}

export async function disconnectIntervalsAccount(userId: number) {
  await pool.query(`delete from intervals_connections where user_id = $1`, [userId]);
}

// Логин-пароль от аккаунта intervals.icu (не API-ключ) — нужны, чтобы дёрнуть
// activities-sync (форсировать подтяжку из COROS). Хранятся зашифрованными.
export async function setIntervalsAccountCredentials(userId: number, email: string, password: string) {
  await pool.query(
    `update intervals_connections set icu_email = $2, icu_password = $3 where user_id = $1`,
    [userId, email, encryptToken(password)]
  );
}

// Расшифрованные логин-пароль — для админки (показать по галочке).
export async function getIntervalsAccountCredentials(userId: number) {
  const { rows } = await pool.query(
    `select icu_athlete_id, icu_email, icu_password from intervals_connections where user_id = $1`,
    [userId]
  );
  const conn = rows[0];
  if (!conn?.icu_email || !conn?.icu_password) return null;
  return {
    athleteId: conn.icu_athlete_id as string | null,
    email: conn.icu_email as string,
    password: decryptToken(conn.icu_password)
  };
}

export type IntervalsForceResult =
  | { forced: true }
  | { forced: false; reason: "no_credentials" | "login_failed" | "sync_failed"; detail?: string };

// Воспроизводит то, что делает сайт intervals.icu при заходе: логинится
// (POST /api/login, multipart email+password) и дёргает activities-sync,
// который заставляет intervals.icu подтянуть свежие тренировки из COROS.
export async function forceIntervalsAccountRefresh(userId: number): Promise<IntervalsForceResult> {
  const { rows } = await pool.query(
    `select icu_athlete_id, icu_email, icu_password from intervals_connections where user_id = $1`,
    [userId]
  );
  const conn = rows[0];
  if (!conn?.icu_email || !conn?.icu_password) {
    return { forced: false, reason: "no_credentials" };
  }

  const password = decryptToken(conn.icu_password);
  const form = new FormData();
  form.append("email", conn.icu_email);
  form.append("password", password);

  const loginResponse = await fetch("https://intervals.icu/api/login?deviceClass=desktop", {
    method: "POST",
    body: form
  });
  if (!loginResponse.ok) {
    return { forced: false, reason: "login_failed", detail: `status=${loginResponse.status}` };
  }

  // куки сессии из Set-Cookie (athlete_id + locale)
  const setCookies =
    typeof loginResponse.headers.getSetCookie === "function"
      ? loginResponse.headers.getSetCookie()
      : [loginResponse.headers.get("set-cookie") ?? ""].filter(Boolean);
  const cookieHeader = setCookies.map((c) => c.split(";")[0]).join("; ");
  if (!cookieHeader) {
    return { forced: false, reason: "login_failed", detail: "no session cookie" };
  }

  const syncResponse = await fetch(
    `https://intervals.icu/api/athlete/${encodeURIComponent(conn.icu_athlete_id)}/activities-sync`,
    { method: "POST", headers: { Cookie: cookieHeader } }
  );
  if (!syncResponse.ok) {
    return { forced: false, reason: "sync_failed", detail: `status=${syncResponse.status}` };
  }

  return { forced: true };
}

async function getConnection(userId: number) {
  const { rows } = await pool.query(
    `
      select user_id, icu_athlete_id, api_key, connected_at, last_synced_at, last_deep_synced_at
      from intervals_connections
      where user_id = $1
    `,
    [userId]
  );
  return rows[0] ?? null;
}

function isRunningActivity(activity: IntervalsActivity) {
  return RUN_TYPES.has((activity.type ?? "").toLowerCase());
}

// Набор высоты по барометру часов (поток altitude). total_elevation_gain от
// intervals.icu при включённой коррекции высоты посчитан по рельефной карте под
// GPS-треком (fixed_altitude): дрожание GPS гоняет точку по склонам, и на ровной
// пробежке выходит 99 м вместо 36 м с часов. Фильтр шума 2 м: подъём засчитываем,
// только когда высота ушла от опорной точки дальше порога (на примере — 34 м)
export const ELEVATION_NOISE_THRESHOLD_M = 2;

export function computeElevationGain(altitude: number[], threshold = ELEVATION_NOISE_THRESHOLD_M) {
  const points = altitude.filter((value) => Number.isFinite(value));
  if (points.length < 2) {
    return null;
  }
  let gain = 0;
  let reference = points[0]!;
  for (const value of points) {
    if (value - reference >= threshold) {
      gain += value - reference;
      reference = value;
    } else if (reference - value >= threshold) {
      reference = value;
    }
  }
  return gain;
}

async function fetchActivityStreams(apiKey: string, activityId: string) {
  const types = "time,distance,heartrate,cadence,velocity_smooth,altitude,fixed_altitude,latlng,watts";
  const response = await intervalsFetch(
    apiKey,
    `/activity/${encodeURIComponent(activityId)}/streams?types=${types}`
  );
  if (!response.ok) throw new Error(`INTERVALS_STREAMS_FAILED status=${response.status}`);

  const entries = (await response.json()) as StreamEntry[];
  const byType = new Map(entries.map((entry) => [entry.type, entry]));
  const numberData = (type: string) => byType.get(type)?.data ?? undefined;
  const latlngEntry = byType.get("latlng");

  const deviceAltitude = parseInterpolatedNumberStream(numberData("altitude"));
  const streams = {
    distance: parseInterpolatedNumberStream(numberData("distance")),
    time: parseInterpolatedNumberStream(numberData("time")),
    // лояльные (null→0, длина сохранена): в этих потоках COROS часто есть null
    // на старте/в паузах, а строгий парсер выбрасывал весь массив
    heartrate: parseLenientNumberStream(numberData("heartrate")),
    cadence: parseLenientNumberStream(numberData("cadence")),
    altitude: parseInterpolatedNumberStream(numberData("fixed_altitude") ?? numberData("altitude")),
    velocity_smooth: parseLenientNumberStream(numberData("velocity_smooth")),
    latlng:
      latlngEntry?.data2 != null ? zipLatLng(latlngEntry) : parseLatLngStream(latlngEntry?.data ?? undefined),
    watts: parseLenientNumberStream(numberData("watts"))
  } satisfies ActivityStreams;

  return { streams, deviceElevationGain: computeElevationGain(deviceAltitude) };
}

// Хвост автокруга (последние метры после целых километров: 3 м / 1 с) — не круг.
// Порог не трогает осознанно короткие круги: ускорения (~100 м) и стоячие паузы отдыха (60+ с)
function isRemainderLap(lap: IntervalsLap) {
  return (lap.distance ?? 0) < 30 && (lap.elapsed_time ?? 0) < 15;
}

async function fetchActivityLaps(apiKey: string, activityId: string) {
  const response = await intervalsFetch(
    apiKey,
    `/activity/${encodeURIComponent(activityId)}/intervals`
  );
  if (!response.ok) throw new Error(`INTERVALS_LAPS_FAILED status=${response.status}`);
  const payload = (await response.json()) as { id?: string; icu_intervals?: IntervalsLap[] | null } | null;
  const laps = payload?.icu_intervals;
  // Ручные записи и некоторые записи часов приходят без разбивки, даже с потоками.
  // Только явный null для этой активности допустим. [] означает удалить круги.
  if (laps === null && payload?.id === activityId) return null;
  if ((payload?.id !== undefined && payload.id !== activityId) || !Array.isArray(laps) ||
      laps.some(lap => !lap || (typeof lap.distance !== "number" && typeof lap.elapsed_time !== "number"))) {
    throw new Error("INTERVALS_LAPS_INVALID");
  }
  return laps.filter((lap) => !isRemainderLap(lap));
}

async function isDeletedActivity(userId: number, activity: IntervalsActivity) {
  const { rows } = await pool.query(
    `
      select 1 from deleted_source_activities
      where source = 'intervals' and source_activity_id = $1
      union all
      select 1 from deleted_strava_activities
      where user_id = $2 and strava_activity_id::text = $3
      limit 1
    `,
    [activity.id, userId, activity.strava_id ?? ""]
  );
  return rows.length > 0;
}

async function syncSingleIntervalsActivity(
  userId: number,
  apiKey: string,
  activity: IntervalsActivity,
  options?: { skipNotification?: boolean }
) {
  // Удалена тренером или атлетом — обратно не импортируем
  if (await isDeletedActivity(userId, activity)) {
    return { workoutId: null, isNewWorkout: false, deduped: true };
  }

  // Тренировка могла уже приехать из Strava раньше — не создаем дубль
  if (activity.strava_id) {
    const { rows } = await pool.query(
      `select id from workouts where user_id = $1 and strava_activity_id = $2`,
      [userId, activity.strava_id]
    );
    if (rows[0]) {
      return { workoutId: rows[0].id as number, isNewWorkout: false, deduped: true };
    }
  }

  const [laps, streamsData] = await Promise.all([
    fetchActivityLaps(apiKey, activity.id),
    fetchActivityStreams(apiKey, activity.id)
  ]);
  const client = await pool.connect();
  let workoutId: number;
  let isNewWorkout = false;

  try {
    await client.query("BEGIN");

    const workoutResult = await client.query(
      `
        insert into workouts (
          user_id,
          source,
          source_activity_id,
          name,
          strava_name,
          sport_type,
          start_date,
          distance_meters,
          moving_time_seconds,
          elapsed_time_seconds,
          elevation_gain,
          average_speed,
          average_heartrate,
          max_heartrate,
          grade_adjusted_speed,
          average_cadence,
          average_stride,
          training_load,
          device_name,
          calories
        )
        values ($1,'intervals',$2,$3,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
        on conflict (source, source_activity_id) do update
        set name = coalesce(workouts.custom_name, excluded.strava_name),
            strava_name = excluded.strava_name,
            sport_type = excluded.sport_type,
            start_date = excluded.start_date,
            distance_meters = excluded.distance_meters,
            moving_time_seconds = excluded.moving_time_seconds,
            elapsed_time_seconds = excluded.elapsed_time_seconds,
            elevation_gain = excluded.elevation_gain,
            average_speed = excluded.average_speed,
            average_heartrate = excluded.average_heartrate,
            max_heartrate = excluded.max_heartrate,
            grade_adjusted_speed = excluded.grade_adjusted_speed,
            average_cadence = excluded.average_cadence,
            average_stride = excluded.average_stride,
            training_load = excluded.training_load,
            device_name = excluded.device_name,
            calories = excluded.calories
        returning id, (xmax = 0) as inserted
      `,
      [
        userId,
        activity.id,
        sanitizeActivityName(activity.name),
        activity.type ?? "Run",
        activity.start_date,
        activity.distance ?? 0,
        activity.moving_time ?? 0,
        activity.elapsed_time ?? 0,
        activity.total_elevation_gain ?? 0,
        activity.average_speed,
        activity.average_heartrate ?? null,
        activity.max_heartrate ?? null,
        activity.gap ?? null,
        activity.average_cadence ?? null,
        activity.average_stride ?? null,
        activity.icu_training_load ?? null,
        activity.device_name ?? null,
        typeof activity.calories === "number" && activity.calories > 0 ? Math.round(activity.calories) : null
      ]
    );

    workoutId = workoutResult.rows[0].id as number;
    isNewWorkout = workoutResult.rows[0].inserted === true;

    if (laps !== null) {
      await client.query(`delete from workout_laps where workout_id = $1`, [workoutId]);
    }
    if (laps?.length) {
      await client.query(
        `
          insert into workout_laps (
            workout_id, strava_lap_id, name, distance_meters,
            elapsed_time_seconds, average_speed, average_heartrate,
            elevation_gain, start_index, end_index
          )
          select
            $1,
            unnest($2::bigint[]),
            unnest($3::text[]),
            unnest($4::float8[]),
            unnest($5::int[]),
            unnest($6::float8[]),
            unnest($7::float8[]),
            unnest($8::float8[]),
            unnest($9::int[]),
            unnest($10::int[])
        `,
        [
          workoutId,
          laps.map((lap, index) => lap.id ?? index + 1),
          laps.map((lap) => lap.label ?? null),
          laps.map((lap) => lap.distance ?? 0),
          laps.map((lap) => Math.round(lap.elapsed_time ?? 0)),
          laps.map((lap) => lap.average_speed ?? null),
          laps.map((lap) => lap.average_heartrate ?? null),
          laps.map((lap) => lap.total_elevation_gain ?? null),
          laps.map((lap) => lap.start_index ?? null),
          laps.map((lap) => lap.end_index ?? null)
        ]
      );
    }

    if (isNewWorkout || laps !== null || Object.values(streamsData.streams).some(series => series.length)) {
      await saveActivityStreams(workoutId, streamsData.streams, client);
    }
    if (laps?.length) await applyLapElevationChanges(workoutId, streamsData.streams.altitude, client);
    if (streamsData.deviceElevationGain !== null) {
      await client.query(`update workouts set elevation_gain = $2 where id = $1`, [workoutId, streamsData.deviceElevationGain]);
    }
    if (isNewWorkout && !options?.skipNotification) await enqueueNewWorkoutTelegramNotification(workoutId, client);
    await client.query("COMMIT");

    // Авто-фикс GPS при поступлении — только явно битые заезды, не блокируя импорт
    void maybeAutoFixWorkoutGps(userId, workoutId, activity.average_speed).catch((error) => {
      addStravaEvent({
        source: "system",
        level: "warn",
        message: "gps auto-fix failed",
        details: { workoutId, error: error instanceof Error ? error.message : "Unknown error" }
      });
    });
    void analyzeWorkout(workoutId).catch((error) => {
      addStravaEvent({
        source: "system",
        level: "warn",
        message: "workout analysis failed",
        details: {
          workoutId,
          error: error instanceof Error ? error.message : "Unknown error"
        }
      });
    });
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  return { workoutId, isNewWorkout, deduped: false };
}

// Авто-применение GPS-фикса при импорте. Консервативно:
// 1) дешёвый пред-фильтр по среднему темпу (нереально быстрый = сбой);
// 2) не трогаем, если уже есть коррекция (ручная или прежняя авто);
// 3) применяем ТОЛЬКО уверенную полную реконструкцию (full_rebuild + high) —
//    это катастрофический сбой; локальные всплески (segment_cleanup) оставляем
//    тренеру, чтобы не портить в основном нормальные заезды.
async function maybeAutoFixWorkoutGps(userId: number, workoutId: number, recordedSpeed: number | null) {
  if (!recordedSpeed || recordedSpeed <= AUTOFIX_SUSPECT_SPEED_MPS) {
    return;
  }
  if (await getActiveWorkoutCorrection(workoutId)) {
    return;
  }
  const workoutResult = await pool.query(`select * from workouts where id = $1`, [workoutId]);
  const workout = workoutResult.rows[0];
  if (!workout || !/run/i.test(String(workout.sport_type ?? ""))) {
    return;
  }
  const lapsResult = await pool.query(
    `select * from workout_laps where workout_id = $1 order by id asc`,
    [workoutId]
  );
  const streams = await getStoredActivityStreams(workoutId);
  const profile = await buildAthleteCadenceProfile(userId, workoutId);
  const preview = buildGpsFixPreview(workout, lapsResult.rows, streams, profile);
  if (!preview || preview.metadata.mode !== "full_rebuild" || preview.metadata.confidence !== "high") {
    return;
  }
  await upsertWorkoutCorrection(workoutId, userId, "gps_autofix", preview);
  await analyzeWorkout(workoutId);
  addStravaEvent({
    source: "system",
    level: "info",
    message: "gps auto-fix applied",
    details: {
      workoutId,
      from: Math.round(Number(workout.distance_meters) || 0),
      to: Math.round(preview.correctedWorkout.distance_meters)
    }
  });
}

// Advisory lock живёт в сессии Postgres: берём и снимаем его на одном и том же
// соединении, иначе unlock уходит в чужое соединение пула и лок остаётся висеть
async function tryAcquireSyncLock(userId: number) {
  const client = await pool.connect();
  try {
    const { rows } = await client.query(`select pg_try_advisory_lock($1, $2) as locked`, [
      INTERVALS_SYNC_LOCK_NAMESPACE,
      userId
    ]);
    if (rows[0]?.locked === true) {
      return client;
    }
  } catch (error) {
    client.release();
    throw error;
  }
  client.release();
  return null;
}

async function releaseSyncLock(lockClient: pg.PoolClient, userId: number) {
  try {
    await lockClient.query(`select pg_advisory_unlock($1, $2)`, [INTERVALS_SYNC_LOCK_NAMESPACE, userId]);
    lockClient.release();
  } catch (error) {
    // соединение в неизвестном состоянии — выбрасываем его из пула вместе с локом
    lockClient.release(error instanceof Error ? error : true);
  }
}

async function markSyncStarted(userId: number, startedAt: Date) {
  await pool.query(
    `update intervals_connections set sync_started_at = $2, last_sync_error = null where user_id = $1`,
    [userId, startedAt.toISOString()]
  );
}

async function markSyncCompleted(userId: number, finishedAt: Date, wasDeep: boolean) {
  await pool.query(
    `
      update intervals_connections
      set last_synced_at = $2,
          last_deep_synced_at = case when $3 then $2 else last_deep_synced_at end,
          sync_started_at = null
      where user_id = $1
    `,
    [userId, finishedAt.toISOString(), wasDeep]
  );
}

async function markSyncFailed(userId: number, error: unknown) {
  const message = error instanceof Error ? error.message : "Unknown error";
  await pool.query(
    `update intervals_connections set sync_started_at = null, last_sync_error = $2 where user_id = $1`,
    [userId, message.slice(0, 500)]
  );
}

function formatOldest(date: Date) {
  return date.toISOString().slice(0, 19);
}

export async function syncIntervalsLatestActivities(
  userId: number,
  options?: { forceDeep?: boolean }
): Promise<IntervalsSyncResult> {
  const lockClient = await tryAcquireSyncLock(userId);
  if (!lockClient) {
    return { synced: false, reason: "already_running" };
  }

  const startedAt = new Date();

  try {
    const connection = await getConnection(userId);
    if (!connection) {
      return { synced: false, reason: "not_connected" };
    }

    await markSyncStarted(userId, startedAt);

    const apiKey = decryptToken(connection.api_key);
    // Обычный тик смотрит на 36ч назад — дешево, но не видит тренировки,
    // загруженные в intervals.icu задним числом. Раз в сутки делаем
    // глубокий проход на DEEP_SYNC_DAYS, который их подбирает.
    // Ручная синхронизация из админки всегда глубокая: intervals.icu заносит
    // историю с часов (COROS backfill) с задержкой, обычный 36ч-тик её не видит
    const deepDue =
      Boolean(options?.forceDeep) ||
      !connection.last_deep_synced_at ||
      Date.now() - new Date(connection.last_deep_synced_at).getTime() > DEEP_SYNC_INTERVAL_MS;
    const oldestByMode = !connection.last_synced_at
      ? SYNC_FLOOR
      : deepDue
        ? new Date(Date.now() - DEEP_SYNC_DAYS * 24 * 60 * 60 * 1000)
        : new Date(new Date(connection.last_synced_at).getTime() - SYNC_LOOKBACK_MS);
    const oldest = oldestByMode < SYNC_FLOOR ? SYNC_FLOOR : oldestByMode;

    const response = await intervalsFetch(
      apiKey,
      `/athlete/${encodeURIComponent(connection.icu_athlete_id)}/activities?oldest=${formatOldest(oldest)}`
    );

    if (!response.ok) {
      const errorBody = (await response.text()).slice(0, 500);
      throw new Error(
        `INTERVALS_ACTIVITIES_FAILED status=${response.status} ${response.statusText} body=${errorBody}`
      );
    }

    const activities = (await response.json()) as IntervalsActivity[];
    const runningActivities = activities.filter(isRunningActivity);
    let imported = 0;
    let firstFailure: Error | undefined;
    for (const activity of runningActivities) {
      try {
        const result = await syncSingleIntervalsActivity(userId, apiKey, activity);
        if (result.isNewWorkout) imported += 1;
      } catch (error) {
        firstFailure ??= error instanceof Error ? error : new Error(String(error));
        // Не продолжаем нагружать источник после исчерпания лимита запросов.
        if (firstFailure.message.includes("status=429") || String(error).includes("status=429")) break;
      }
    }
    // Не сдвигаем дату успешной синхронизации, чтобы повторить неполную запись.
    if (firstFailure) throw firstFailure;

    const finishedAt = new Date();
    await markSyncCompleted(userId, finishedAt, deepDue || !connection.last_synced_at);

    return {
      synced: true,
      imported,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString()
    };
  } catch (error) {
    await markSyncFailed(userId, error);
    throw error;
  } finally {
    await releaseSyncLock(lockClient, userId);
  }
}

// Раз в час логинимся и дёргаем activities-sync за каждого атлета с сохранённым
// логином-паролем — воспроизводит заход на сайт, форсит подтяжку из COROS.
// Импорт к нам делает обычный 15-мин синк (свежая тренировка попадает в его окно).
export async function forceDueIntervalsAthletes(logger?: FastifyBaseLogger) {
  const { rows } = await pool.query(
    `select user_id from intervals_connections where icu_email is not null and icu_password is not null`
  );
  logger?.info({ athletes: rows.length }, "intervals force-refresh tick");
  let forced = 0;
  for (const row of rows) {
    const userId = row.user_id as number;
    try {
      const result = await forceIntervalsAccountRefresh(userId);
      if (result.forced) {
        forced += 1;
      } else {
        logger?.warn({ userId, reason: result.reason }, "intervals force-refresh skipped");
      }
    } catch (error) {
      logger?.error({ err: error, userId }, "intervals force-refresh failed");
      addStravaEvent({
        source: "cron",
        level: "error",
        message: "intervals force-refresh failed",
        details: { userId, error: error instanceof Error ? error.message : "Unknown error" }
      });
    }
  }
  addStravaEvent({
    source: "cron",
    level: "info",
    message: "intervals force-refresh tick",
    details: { athletes: rows.length, forced }
  });
  return forced;
}

// Форс всех + синк всех: логинимся за каждого с сохранённым логином (подтолкнуть
// COROS), ждём подтяжку, затем глубокий синк по всем подключённым. Для кнопки в TG.
export async function forceAndSyncAllAthletes(): Promise<{
  forcedNames: string[];
  imported: number;
  perAthlete: Array<{ username: string; imported: number }>;
}> {
  const credentialed = await pool.query(
    `select ic.user_id, u.full_name from intervals_connections ic join users u on u.id = ic.user_id
     where ic.icu_email is not null and ic.icu_password is not null order by u.full_name`
  );
  const forcedNames: string[] = [];
  for (const row of credentialed.rows) {
    try {
      const r = await forceIntervalsAccountRefresh(row.user_id as number);
      if (r.forced) forcedNames.push(row.full_name as string);
    } catch {
      /* пропускаем — синк всё равно попробует */
    }
  }
  // даём intervals.icu время подтянуть из COROS
  await sleep(9000);

  const connected = await pool.query(
    `select ic.user_id, u.full_name from intervals_connections ic join users u on u.id = ic.user_id order by u.full_name`
  );
  let imported = 0;
  const perAthlete: Array<{ username: string; imported: number }> = [];
  for (const row of connected.rows) {
    try {
      const result = await syncIntervalsLatestActivities(row.user_id as number, { forceDeep: true });
      const n = result.synced ? result.imported : 0;
      imported += n;
      if (n > 0) perAthlete.push({ username: row.full_name as string, imported: n });
    } catch {
      /* игнорируем частные ошибки, отчитаемся по остальным */
    }
  }
  return { forcedNames, imported, perAthlete };
}

export async function syncDueIntervalsAthletes(logger?: FastifyBaseLogger) {
  const intervalMinutes = config.STRAVA_SYNC_INTERVAL_MINUTES;
  // Синкаем ВСЕХ подключённых на каждом тике. Раньше был фильтр
  // last_synced_at < now() - 15мин, но при 15-мин тике это давало гонку на границе:
  // атлеты «не дозревали» ровно на тик и расползались по разным 15-мин корзинам
  // (у одних синк 10:22, у других 10:37). Один activities-запрос на атлета — дёшево.
  const { rows } = await pool.query(
    `
      select user_id
      from intervals_connections
      order by coalesce(last_synced_at, to_timestamp(0)) asc
    `
  );

  logger?.info({ athletes: rows.length, intervalMinutes }, "intervals cron tick");
  addStravaEvent({
    source: "cron",
    level: "info",
    message: "intervals cron tick",
    details: { athletes: rows.length, intervalMinutes }
  });

  for (const row of rows) {
    const userId = row.user_id as number;
    try {
      const result = await syncIntervalsLatestActivities(userId);
      logger?.info({ userId, result }, "intervals cron sync completed");
      addStravaEvent({
        source: "cron",
        level: "info",
        message: "intervals cron sync completed",
        details: { userId, result }
      });
    } catch (error) {
      logger?.error({ err: error, userId }, "intervals cron sync failed");
      addStravaEvent({
        source: "cron",
        level: "error",
        message: "intervals cron sync failed",
        details: {
          userId,
          error: error instanceof Error ? error.message : "Unknown error"
        }
      });
    }
  }

  return rows.length;
}

export async function withIntervalsSyncLock<T>(
  userId: number,
  fn: () => Promise<T>
): Promise<{ locked: false } | { locked: true; value: T }> {
  const lockClient = await tryAcquireSyncLock(userId);
  if (!lockClient) return { locked: false };
  try {
    return { locked: true, value: await fn() };
  } finally {
    await releaseSyncLock(lockClient, userId);
  }
}

// Чтение беговых активностей за произвольный диапазон (без записи в БД и без
// изменения SYNC_FLOOR / курсора регулярной синхронизации).
export async function fetchIntervalsRunningActivitiesInRange(
  userId: number,
  oldest: Date,
  newest: Date
): Promise<{ icuAthleteId: string; apiKey: string; activities: IntervalsActivity[] } | null> {
  const connection = await getConnection(userId);
  if (!connection) return null;

  const apiKey = decryptToken(connection.api_key);
  const response = await intervalsFetch(
    apiKey,
    `/athlete/${encodeURIComponent(connection.icu_athlete_id)}/activities?oldest=${formatOldest(oldest)}&newest=${formatOldest(newest)}`
  );
  if (!response.ok) {
    const errorBody = (await response.text()).slice(0, 500);
    throw new Error(
      `INTERVALS_ACTIVITIES_FAILED status=${response.status} ${response.statusText} body=${errorBody}`
    );
  }
  const activities = (await response.json()) as IntervalsActivity[];
  return {
    icuAthleteId: connection.icu_athlete_id as string,
    apiKey,
    activities: activities.filter(isRunningActivity)
  };
}

// Импорт одной отсутствующей исторической пробежки без Telegram-уведомлений.
// Если запись уже есть в БД по (source, source_activity_id), не перезаписываем.
export async function importHistoricalIntervalsActivity(
  userId: number,
  apiKey: string,
  activity: IntervalsActivity
) {
  const existing = await pool.query(
    `select id from workouts where source = 'intervals' and source_activity_id = $1 limit 1`,
    [activity.id]
  );
  if (existing.rows[0]) {
    return { workoutId: existing.rows[0].id as number, isNewWorkout: false, deduped: true };
  }
  return syncSingleIntervalsActivity(userId, apiKey, activity, { skipNotification: true });
}
