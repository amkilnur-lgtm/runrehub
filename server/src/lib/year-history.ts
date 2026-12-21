import { pool } from "./db.js";
import {
  fetchIntervalsRunningActivitiesInRange,
  importHistoricalIntervalsActivity,
  sanitizeActivityName,
  withIntervalsSyncLock,
  type IntervalsActivity
} from "./intervals.js";
import { addStravaEvent } from "./strava-events.js";

const CLUB_TZ = "Asia/Yekaterinburg";
const MONTH_NAMES = [
  "Январь", "Февраль", "Март", "Апрель", "Май", "Июнь",
  "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"
];

// Пороги для обнаружения спорных пар (вероятных дублей между Strava-архивом
// до июля и записями часов в intervals.icu без strava_id).
const CONFLICT_START_WINDOW_MS = 10 * 60 * 1000; // ±10 минут
const CONFLICT_DISTANCE_ABS_M = 500;
const CONFLICT_DISTANCE_REL = 0.15;
const CONFLICT_TIME_ABS_S = 180;
const CONFLICT_TIME_REL = 0.15;

const clubPartsFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: CLUB_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
});

const clubDayLabelFmt = new Intl.DateTimeFormat("ru-RU", {
  timeZone: CLUB_TZ,
  day: "numeric",
  month: "long"
});

function getClubDateParts(date: Date) {
  const parts = clubPartsFmt.formatToParts(date);
  const year = Number(parts.find((p) => p.type === "year")?.value ?? 0);
  const month = Number(parts.find((p) => p.type === "month")?.value ?? 0);
  const day = Number(parts.find((p) => p.type === "day")?.value ?? 0);
  return { year, month, day };
}

export type DbYearWorkout = {
  id: number;
  source: string;
  source_activity_id: string | null;
  strava_activity_id: string | null;
  name: string;
  start_date: string;
  distance_meters: number;
  moving_time_seconds: number;
  corrected_distance_meters: number | null;
  corrected_moving_time_seconds: number | null;
};

export type ActivityStatus = "matched" | "missing" | "conflict" | "excluded";

export type ConflictTarget = {
  workoutId: number;
  name: string;
  startDate: string;
  distanceMeters: number;
  movingTimeSeconds: number;
  source: string;
};

export type ClassifiedYearActivity = {
  activityId: string;
  stravaId: string | null;
  name: string;
  startDate: string;
  month: number;
  distanceMeters: number;
  movingTimeSeconds: number;
  deviceName: string | null;
  status: ActivityStatus;
  conflictWith: ConflictTarget | null;
};

export type YearHistoryMonth = {
  month: number;
  label: string;
  dbCount: number;
  dbMeters: number;
  sourceCount: number;
  sourceMeters: number;
  matchedCount: number;
  missingCount: number;
  missingMeters: number;
  conflictCount: number;
  excludedCount: number;
};

export type YearHistorySummary = {
  year: number;
  period: string | null;
  months: YearHistoryMonth[];
  totals: {
    dbCount: number;
    dbMeters: number;
    sourceCount: number;
    sourceMeters: number;
    matchedCount: number;
    missingCount: number;
    missingMeters: number;
    conflictCount: number;
    excludedCount: number;
  };
  missing: ClassifiedYearActivity[];
  conflicts: ClassifiedYearActivity[];
};

function isLikelyDuplicate(activity: IntervalsActivity, workout: DbYearWorkout): boolean {
  const actStart = Date.parse(activity.start_date);
  const dbStart = Date.parse(workout.start_date);
  if (!Number.isFinite(actStart) || !Number.isFinite(dbStart)) return false;
  if (Math.abs(actStart - dbStart) > CONFLICT_START_WINDOW_MS) return false;

  const actDist = Math.max(0, Number(activity.distance) || 0);
  const dbDistRaw = Math.max(0, Number(workout.distance_meters) || 0);
  const dbDistCorr = workout.corrected_distance_meters != null ? Math.max(0, Number(workout.corrected_distance_meters)) : null;

  const distClose = (a: number, b: number) => {
    const maxD = Math.max(a, b);
    if (maxD === 0) return true;
    return Math.abs(a - b) <= Math.max(CONFLICT_DISTANCE_ABS_M, maxD * CONFLICT_DISTANCE_REL);
  };

  if (distClose(actDist, dbDistRaw) || (dbDistCorr !== null && distClose(actDist, dbDistCorr))) {
    return true;
  }

  const actTime = Math.max(0, Number(activity.moving_time ?? activity.elapsed_time) || 0);
  const dbTimeRaw = Math.max(0, Number(workout.moving_time_seconds) || 0);
  const dbTimeCorr =
    workout.corrected_moving_time_seconds != null ? Math.max(0, Number(workout.corrected_moving_time_seconds)) : null;

  const timeClose = (a: number, b: number) => {
    const maxT = Math.max(a, b);
    if (maxT === 0) return false;
    return Math.abs(a - b) <= Math.max(CONFLICT_TIME_ABS_S, maxT * CONFLICT_TIME_REL);
  };

  return timeClose(actTime, dbTimeRaw) || (dbTimeCorr !== null && timeClose(actTime, dbTimeCorr));
}

export function classifyYearActivities(
  sourceActivities: IntervalsActivity[],
  dbWorkouts: DbYearWorkout[],
  deletedIntervalsIds: Set<string>,
  deletedStravaIds: Set<string>,
  year: number
): YearHistorySummary {
  const months: YearHistoryMonth[] = MONTH_NAMES.map((label, idx) => ({
    month: idx + 1,
    label,
    dbCount: 0,
    dbMeters: 0,
    sourceCount: 0,
    sourceMeters: 0,
    matchedCount: 0,
    missingCount: 0,
    missingMeters: 0,
    conflictCount: 0,
    excludedCount: 0
  }));

  const byIntervalsId = new Map<string, DbYearWorkout>();
  const byStravaId = new Map<string, DbYearWorkout>();
  let minDbDate: Date | null = null;
  let maxDbDate: Date | null = null;

  for (const w of dbWorkouts) {
    if (w.source === "intervals" && w.source_activity_id) {
      byIntervalsId.set(w.source_activity_id, w);
    }
    if (w.strava_activity_id) {
      byStravaId.set(String(w.strava_activity_id), w);
    }
    const start = new Date(w.start_date);
    if (!Number.isFinite(start.getTime())) continue;
    const parts = getClubDateParts(start);
    if (parts.year !== year) continue;
    const m = months[parts.month - 1]!;
    const effectiveMeters = Number(w.corrected_distance_meters ?? w.distance_meters ?? 0) || 0;
    m.dbCount += 1;
    m.dbMeters += effectiveMeters;
    if (!minDbDate || start < minDbDate) minDbDate = start;
    if (!maxDbDate || start > maxDbDate) maxDbDate = start;
  }

  const missing: ClassifiedYearActivity[] = [];
  const conflicts: ClassifiedYearActivity[] = [];

  const sortedSource = [...sourceActivities].sort(
    (a, b) => Date.parse(a.start_date) - Date.parse(b.start_date)
  );

  for (const act of sortedSource) {
    const start = new Date(act.start_date);
    if (!Number.isFinite(start.getTime())) continue;
    const parts = getClubDateParts(start);
    if (parts.year !== year) continue;

    const m = months[parts.month - 1]!;
    const dist = Math.max(0, Number(act.distance) || 0);
    const movingTime = Math.max(0, Number(act.moving_time ?? act.elapsed_time) || 0);
    m.sourceCount += 1;
    m.sourceMeters += dist;

    let status: ActivityStatus;
    let conflictWith: ConflictTarget | null = null;

    if (deletedIntervalsIds.has(act.id) || (act.strava_id && deletedStravaIds.has(String(act.strava_id)))) {
      status = "excluded";
      m.excludedCount += 1;
    } else if (byIntervalsId.has(act.id) || (act.strava_id && byStravaId.has(String(act.strava_id)))) {
      status = "matched";
      m.matchedCount += 1;
    } else {
      const candidate = dbWorkouts.find((w) => isLikelyDuplicate(act, w));
      if (candidate) {
        status = "conflict";
        m.conflictCount += 1;
        conflictWith = {
          workoutId: candidate.id,
          name: candidate.name,
          startDate: candidate.start_date,
          distanceMeters: Number(candidate.corrected_distance_meters ?? candidate.distance_meters ?? 0) || 0,
          movingTimeSeconds: Number(candidate.corrected_moving_time_seconds ?? candidate.moving_time_seconds ?? 0) || 0,
          source: candidate.source
        };
      } else {
        status = "missing";
        m.missingCount += 1;
        m.missingMeters += dist;
      }
    }

    const item: ClassifiedYearActivity = {
      activityId: act.id,
      stravaId: act.strava_id ? String(act.strava_id) : null,
      name: sanitizeActivityName(act.name),
      startDate: act.start_date,
      month: parts.month,
      distanceMeters: dist,
      movingTimeSeconds: movingTime,
      deviceName: act.device_name ?? null,
      status,
      conflictWith
    };

    if (status === "missing") missing.push(item);
    else if (status === "conflict") conflicts.push(item);
  }

  const totals = months.reduce(
    (acc, m) => ({
      dbCount: acc.dbCount + m.dbCount,
      dbMeters: acc.dbMeters + m.dbMeters,
      sourceCount: acc.sourceCount + m.sourceCount,
      sourceMeters: acc.sourceMeters + m.sourceMeters,
      matchedCount: acc.matchedCount + m.matchedCount,
      missingCount: acc.missingCount + m.missingCount,
      missingMeters: acc.missingMeters + m.missingMeters,
      conflictCount: acc.conflictCount + m.conflictCount,
      excludedCount: acc.excludedCount + m.excludedCount
    }),
    {
      dbCount: 0,
      dbMeters: 0,
      sourceCount: 0,
      sourceMeters: 0,
      matchedCount: 0,
      missingCount: 0,
      missingMeters: 0,
      conflictCount: 0,
      excludedCount: 0
    }
  );

  let period: string | null = null;
  if (minDbDate && maxDbDate) {
    const first = clubDayLabelFmt.format(minDbDate);
    const last = clubDayLabelFmt.format(maxDbDate);
    period = first === last ? first : `${first} – ${last}`;
  }

  return { year, period, months, totals, missing, conflicts };
}

function yearBoundsUtc(year: number) {
  // Екатеринбург UTC+5 без перехода на летнее время: 01.01 00:00 YEKT = 31.12 19:00 UTC.
  const start = new Date(`${year - 1}-12-31T19:00:00Z`);
  const end = new Date(`${year}-12-31T19:00:00Z`);
  const now = new Date();
  return { oldest: start, newest: end > now ? now : end };
}

async function loadAthleteYearDbContext(userId: number, year: number) {
  // Берём небольшой запас ±1 день для пограничного сопоставления спорных пар.
  const queryStart = `${year - 1}-12-30T00:00:00Z`;
  const queryEnd = `${year + 1}-01-02T00:00:00Z`;

  const [workoutsRes, delSourceRes, delStravaRes] = await Promise.all([
    pool.query<DbYearWorkout>(
      `
        select w.id, w.source, w.source_activity_id,
               w.strava_activity_id::text as strava_activity_id,
               w.name, w.start_date,
               w.distance_meters::float8 as distance_meters,
               w.moving_time_seconds::int as moving_time_seconds,
               wc.corrected_distance_meters::float8 as corrected_distance_meters,
               wc.corrected_moving_time_seconds::int as corrected_moving_time_seconds
          from workouts w
          left join workout_corrections wc on wc.workout_id = w.id
         where w.user_id = $1
           and w.start_date >= $2
           and w.start_date < $3
         order by w.start_date asc
      `,
      [userId, queryStart, queryEnd]
    ),
    pool.query<{ source_activity_id: string }>(
      `select source_activity_id from deleted_source_activities where source = 'intervals'`
    ),
    pool.query<{ strava_activity_id: string }>(
      `select strava_activity_id::text as strava_activity_id from deleted_strava_activities where user_id = $1`,
      [userId]
    )
  ]);

  return {
    dbWorkouts: workoutsRes.rows,
    deletedIntervalsIds: new Set(delSourceRes.rows.map((r) => r.source_activity_id)),
    deletedStravaIds: new Set(delStravaRes.rows.map((r) => r.strava_activity_id))
  };
}

export async function previewAthleteYearHistory(userId: number, year: number) {
  const { oldest, newest } = yearBoundsUtc(year);
  const [dbCtx, fetched] = await Promise.all([
    loadAthleteYearDbContext(userId, year),
    fetchIntervalsRunningActivitiesInRange(userId, oldest, newest)
  ]);

  const summary = classifyYearActivities(
    fetched?.activities ?? [],
    dbCtx.dbWorkouts,
    dbCtx.deletedIntervalsIds,
    dbCtx.deletedStravaIds,
    year
  );

  return {
    connected: fetched !== null,
    icuAthleteId: fetched?.icuAthleteId ?? null,
    ...summary
  };
}

export async function importAthleteYearHistory(userId: number, year: number, activityIds?: string[]) {
  const lockResult = await withIntervalsSyncLock(userId, async () => {
    const { oldest, newest } = yearBoundsUtc(year);
    const [dbCtx, fetched] = await Promise.all([
      loadAthleteYearDbContext(userId, year),
      fetchIntervalsRunningActivitiesInRange(userId, oldest, newest)
    ]);
    if (!fetched) {
      return { ok: false as const, reason: "not_connected" as const };
    }

    const summary = classifyYearActivities(
      fetched.activities,
      dbCtx.dbWorkouts,
      dbCtx.deletedIntervalsIds,
      dbCtx.deletedStravaIds,
      year
    );

    const requested = activityIds ? new Set(activityIds) : null;
    const missingIds = new Set(
      summary.missing
        .filter((item) => !requested || requested.has(item.activityId))
        .map((item) => item.activityId)
    );
    const toImport = fetched.activities.filter((act) => missingIds.has(act.id));

    let imported = 0;
    let deduped = 0;
    let failed = 0;
    let rateLimited = false;
    let firstError: string | null = null;

    for (const activity of toImport) {
      try {
        const res = await importHistoricalIntervalsActivity(userId, fetched.apiKey, activity);
        if (res.isNewWorkout) imported += 1;
        else deduped += 1;
      } catch (error) {
        failed += 1;
        const msg = error instanceof Error ? error.message : String(error);
        firstError ??= msg;
        if (msg.includes("status=429")) {
          rateLimited = true;
          break;
        }
      }
    }

    addStravaEvent({
      source: "system",
      level: failed > 0 ? "warn" : "info",
      message: "year history import completed",
      details: {
        userId,
        year,
        candidates: toImport.length,
        imported,
        deduped,
        failed,
        rateLimited,
        firstError
      }
    });

    return {
      ok: true as const,
      year,
      candidates: toImport.length,
      imported,
      deduped,
      failed,
      rateLimited,
      firstError
    };
  });

  if (!lockResult.locked) {
    return { ok: false as const, reason: "already_running" as const };
  }
  return lockResult.value;
}
