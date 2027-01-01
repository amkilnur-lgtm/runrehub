import { averageHeartrateSql } from "../lib/workout-fields.js";
import { getAthleteZones, getWorkoutZoneSeconds } from "../lib/hr-zones.js";
import { labFileUrl } from "../lib/lab-files.js";
import { FastifyInstance } from "fastify";
import { z } from "zod";
import { getClub } from "../lib/club.js";
import { getHealth } from "../lib/health.js";
import { birthdaySchema } from "./auth.js";

import { getAthleteTrends } from "../lib/athlete-trends.js";
import { requireAuth, requireRole } from "../lib/auth.js";
import { buildStoryCardPng } from "../lib/telegram-notifications.js";
import { escapeTelegramHtml, isTelegramConfigured, sendTelegramAppLink } from "../lib/telegram.js";
import { config } from "../config.js";
import { signStoryLink } from "../lib/story-links.js";
import { pool } from "../lib/db.js";
import { getWorkoutFeeling } from "../lib/workout-feeling.js";
import { getGroupHeatmap, type HeatmapLevel } from "../lib/group-heatmap.js";
import { getAthleteCycles, getAthleteState, type CycleLevel } from "../lib/athlete-cycles.js";
import { getFitnessSummaries } from "../lib/fitness.js";
import { forceIntervalsAccountRefresh, syncIntervalsLatestActivities } from "../lib/intervals.js";
import { getThreshold } from "../lib/pace-zones.js";
import { getOlderUnreviewedWorkouts, getReviewQueue, type ReviewRow } from "../lib/review-queue.js";
import { getWeeklyVolume, HAS_COACH_FEEDBACK_SQL, REVIEW_DONE_SQL } from "../lib/weekly-volume.js";
import { getGroupRecentResults, getGroupUpcomingStarts } from "../lib/race-results.js";
import {
  addWorkoutComment,
  getTrainerFeed,
  getWorkoutLikers,
  getWorkoutLikeState,
  listWorkoutComments
} from "../lib/social.js";
import { buildNextCursor, hasPartialCursor } from "../lib/pagination.js";
import { getStoredActivityStreams, markWorkoutDeleted } from "../lib/strava.js";
import { analyzeWorkout } from "../lib/workout-analysis.js";
import {
  applyWorkoutCorrectionToView,
  buildAthleteCadenceProfile,
  buildManualDistancePreview,
  buildManualTimePreview,
  buildGpsFixPreview,
  buildTrimPreview,
  deleteWorkoutCorrection,
  getActiveWorkoutCorrection,
  upsertWorkoutCorrection
} from "../lib/workout-gps-fix.js";

const workoutCursorQuerySchema = z.object({
  beforeDate: z.string().datetime().optional(),
  beforeId: z.coerce.number().int().positive().optional()
});

const workoutRenameSchema = z.object({
  name: z.string().trim().min(1)
});

const workoutDistanceFixSchema = z.object({
  distanceKm: z.coerce.number().positive().max(500)
});

const workoutTimeFixSchema = z.object({
  movingTimeSeconds: z.coerce.number().int().positive().max(60 * 60 * 24)
});

const workoutTrimSchema = z.object({
  startKm: z.coerce.number().min(0).max(500),
  endKm: z.coerce.number().positive().max(500)
});

const workoutCommentSchema = z.object({
  body: z.string().trim().min(1).max(1000),
  channel: z.enum(["coach", "club"]).default("club")
});
const commentChannelQuery = z.object({ channel: z.enum(["coach", "club"]).default("club") });

// Тренировка принадлежит атлету этого тренера
async function trainerOwnsWorkout(trainerId: number, workoutId: number) {
  const { rows } = await pool.query(
    `select 1 from workouts w join users u on u.id = w.user_id where w.id = $1 and u.coach_id = $2 limit 1`,
    [workoutId, trainerId]
  );
  return rows.length > 0;
}

const ATHLETE_WORKOUTS_PAGE_SIZE = 20;

type AthleteStatsRow = {
  week_distance_meters: number | string | null;
  week_moving_time_seconds: number | string | null;
  week_elevation_gain: number | string | null;
  week_workout_count: number | string | null;
  month_distance_meters: number | string | null;
  month_moving_time_seconds: number | string | null;
  month_elevation_gain: number | string | null;
  month_workout_count: number | string | null;
  year_distance_meters: number | string | null;
  year_moving_time_seconds: number | string | null;
  year_elevation_gain: number | string | null;
  year_workout_count: number | string | null;
  all_time_distance_meters: number | string | null;
  all_time_moving_time_seconds: number | string | null;
  all_time_elevation_gain: number | string | null;
  all_time_workout_count: number | string | null;
};

type TrainerDashboardStatsRow = {
  week_active_athlete_count: number | string | null;
  week_distance_meters: number | string | null;
  week_moving_time_seconds: number | string | null;
  week_workout_count: number | string | null;
  month_active_athlete_count: number | string | null;
  month_distance_meters: number | string | null;
  month_moving_time_seconds: number | string | null;
  month_workout_count: number | string | null;
  year_active_athlete_count: number | string | null;
  year_distance_meters: number | string | null;
  year_moving_time_seconds: number | string | null;
  year_workout_count: number | string | null;
  all_time_active_athlete_count: number | string | null;
  all_time_distance_meters: number | string | null;
  all_time_moving_time_seconds: number | string | null;
  all_time_workout_count: number | string | null;
};

async function notifyAthleteAboutCoachMessage(workoutId: number, text: string) {
  if (!isTelegramConfigured()) return;
  // Личный чат спортсмена с ботом совпадает с Telegram ID, привязанным при входе в Mini App.
  const { rows } = await pool.query(
    `select w.name, a.telegram_user_id::text as chat_id, c.full_name as coach_name
     from workouts w join users a on a.id = w.user_id join users c on c.id = a.coach_id where w.id = $1`,
    [workoutId]
  );
  const row = rows[0];
  if (!row?.chat_id) return;
  const quote = text.length > 300 ? `${text.slice(0, 300)}…` : text;
  await sendTelegramAppLink(
    row.chat_id,
    `💬 <b>${escapeTelegramHtml(row.coach_name ?? "Тренер")}</b> — о пробежке «${escapeTelegramHtml(row.name)}»:\n«${escapeTelegramHtml(quote)}»`,
    `/athlete/workouts/${workoutId}`,
    "Открыть пробежку"
  );
}

export async function trainerRoutes(app: FastifyInstance) {
  async function refreshWorkoutAnalysis(workoutId: number) {
    // Правка уже сохранена. При сбое расчёта повторная отправка может обрезать трек ещё раз.
    try {
      await analyzeWorkout(workoutId);
    } catch (error) {
      app.log.error({ err: error, workoutId }, "workout analysis after correction failed");
    }
  }

  // Картинка 1080×1920 для сторис (кнопка «Поделиться»). Рендер тяжёлый — ограничиваем частоту
  app.get(
    "/api/trainer/workouts/:id/story.png",
    { preHandler: requireAuth, config: { rateLimit: { max: 12, timeWindow: "1 minute" } } },
    async (request, reply) => {
      requireRole(request, ["trainer"]);
      const workoutId = Number((request.params as { id: string }).id);
      if (!Number.isSafeInteger(workoutId)) {
        return reply.code(404).send({ message: "Тренировка не найдена" });
      }
      const { rows } = await pool.query(
        `select u.full_name from workouts w join users u on u.id = w.user_id where w.id = $1 and u.coach_id = $2`,
        [workoutId, request.user.id]
      );
      if (!rows[0]) {
        return reply.code(404).send({ message: "Тренировка не найдена" });
      }
      const png = await buildStoryCardPng(workoutId, rows[0].full_name as string);
      return reply
        .header("Content-Type", "image/png")
        .header("Cache-Control", "private, max-age=300")
        .send(png);
    }
  );

  // Временная публичная ссылка на ту же картинку: Telegram (shareToStory) скачивает
  // её сам, без наших кук. Подпись JWT, живёт 15 минут
  app.get("/api/trainer/workouts/:id/story-link", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const workoutId = Number((request.params as { id: string }).id);
    const { rows } = await pool.query(
      `select 1 from workouts w join users u on u.id = w.user_id where w.id = $1 and u.coach_id = $2`,
      [Number.isSafeInteger(workoutId) ? workoutId : 0, request.user.id]
    );
    if (!rows[0]) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }
    return { url: await signStoryLink(reply, workoutId) };
  });

  app.get("/api/trainer/club", { preHandler: requireAuth }, async (request) => {
    requireRole(request, ["trainer"]);
    return getClub(request.user.id, request.user.id, true);
  });

  app.put("/api/trainer/athletes/:id/birthday", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const athleteId = Number((request.params as { id: string }).id);
    const body = birthdaySchema.parse(request.body);
    const { rowCount } = await pool.query(
      `update users set birthday_day = $3, birthday_month = $4, birthday_hidden = $5
       where id = $1 and coach_id = $2 and role = 'athlete'`,
      [athleteId, request.user.id, body.day, body.month, body.hidden]
    );
    if (!rowCount) return reply.code(404).send({ message: "Спортсмен не найден" });
    return { ok: true, ...body };
  });

  // «Здоровье» спортсмена — только если он дал согласие и не закрыл раздел от тренера
  app.get("/api/trainer/athletes/:id/health", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const athleteId = Number((request.params as { id: string }).id);
    const { rows } = await pool.query(
      `select health_consent_at, health_share_coach from users where id = $1 and coach_id = $2 and role = 'athlete'`,
      [athleteId, request.user.id]
    );
    if (!rows[0]) return reply.code(404).send({ message: "Спортсмен не найден" });
    if (!rows[0].health_consent_at) return { shared: false };
    const health = await getHealth(athleteId);
    // цикл — отдельным разрешением, даже если анализы тренеру закрыты
    const cycle =
      health.cycle.enabled && health.cycle.share_coach
        ? { day: health.cycle.day, alert: health.cycle.alert }
        : null;
    if (!rows[0].health_share_coach) return cycle ? { shared: true, labs: [], lab_files: [], supplements: [], cycle } : { shared: false };
    return { shared: true, labs: health.labs, lab_files: health.lab_files.map((file) => ({ ...file, url: labFileUrl(app, file.id, request.user.id) })), supplements: health.supplements.filter((item) => !item.stopped_on), cycle };
  });


  app.post("/api/trainer/review-queue/:id/skip", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const workoutId = Number((request.params as { id: string }).id);
    if (!(await trainerOwnsWorkout(request.user.id, workoutId))) return reply.code(404).send({ message: "Тренировка не найдена" });
    await pool.query(
      `insert into review_skips (workout_id, coach_id) values ($1, $2)
       on conflict (workout_id, coach_id) do update set skipped_at = now()`,
      [workoutId, request.user.id]
    );
    return { ok: true };
  });

  app.get("/api/trainer/review-queue", { preHandler: requireAuth }, async (request) => {
    requireRole(request, ["trainer"]);
    const [queue, olderQueue] = await Promise.all([
      getReviewQueue(request.user.id),
      getOlderUnreviewedWorkouts(request.user.id)
    ]);
    const athleteIds = Array.from(new Set([...queue, ...olderQueue].map((row) => Number(row.athlete_id))));
    const [fitnessMap, weekVolumes] = athleteIds.length
      ? await Promise.all([getFitnessSummaries(athleteIds), getWeeklyVolume(athleteIds, 1)])
      : [new Map(), { weekStarts: [], byUser: new Map<number, number[]>() }];

    const formatQueueItem = (row: ReviewRow) => {
      const athleteId = Number(row.athlete_id);
      const fitness = fitnessMap.get(athleteId) ?? null;
      const weekMeters = weekVolumes.byUser.get(athleteId)?.[0] ?? 0;
      return {
        id: Number(row.id),
        athlete_id: athleteId,
        athlete_name: row.athlete_name,
        athlete_avatar_url: row.athlete_avatar_url,
        name: row.name,
        start_date: row.start_date,
        distance_meters: Number(row.distance_meters),
        has_reply: Boolean(row.reply_at),
        feeling_effort: row.feeling_effort ?? null,
        feeling_pain: row.feeling_pain ?? null,
        coach_note: row.coach_note ?? null,
        weekly_focus: row.weekly_focus ?? null,
        week_distance_meters: Number(weekMeters),
        freshness: fitness ? { tsb: fitness.tsb, zone: fitness.zone, ramp7: fitness.ramp7 } : null
      };
    };

    const seenReplyIds = new Set<number>();
    const replies = [...queue, ...olderQueue]
      .filter((row) => {
        if (!row.reply_at || seenReplyIds.has(Number(row.id))) return false;
        seenReplyIds.add(Number(row.id));
        return true;
      })
      .map((row) => ({
        workoutId: Number(row.id),
        body: row.reply_body,
        created_at: row.reply_at,
        previousMessage: row.previous_message
      }));

    return {
      workoutIds: queue.map((row) => Number(row.id)),
      replies,
      items: queue.map(formatQueueItem),
      olderItems: olderQueue.map(formatQueueItem)
    };
  });

  app.get("/api/trainer/starts", { preHandler: requireAuth }, async (request) => {
    requireRole(request, ["trainer"]);
    const [upcoming, recent] = await Promise.all([
      getGroupUpcomingStarts(request.user.id, 180),
      getGroupRecentResults(request.user.id)
    ]);
    return { upcoming, recent };
  });

  // Карточка спортсмена: циклы, состояние, заметки. Только спортсмен своей группы
  async function ownsAthlete(coachId: number, athleteId: number) {
    const { rows } = await pool.query(`select 1 from users where id = $1 and coach_id = $2 and role = 'athlete'`, [athleteId, coachId]);
    return Boolean(rows[0]);
  }

  app.get("/api/trainer/athletes/:id/cycles", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const athleteId = Number((request.params as { id: string }).id);
    if (!(await ownsAthlete(request.user.id, athleteId))) return reply.code(404).send({ message: "Спортсмен не найден" });
    const level = String((request.query as { level?: string }).level ?? "week");
    return getAthleteCycles(athleteId, (["week", "blocks", "season"] as string[]).includes(level) ? (level as CycleLevel) : "week");
  });

  app.get("/api/trainer/athletes/:id/state", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const athleteId = Number((request.params as { id: string }).id);
    if (!(await ownsAthlete(request.user.id, athleteId))) return reply.code(404).send({ message: "Спортсмен не найден" });
    const [state, note, roster] = await Promise.all([
      getAthleteState(athleteId),
      pool.query(
        `select body, updated_at, weekly_focus, weekly_focus_updated_at
           from coach_notes where athlete_id = $1 and coach_id = $2`,
        [athleteId, request.user.id]
      ),
      pool.query(
        `select id, full_name, avatar_url
           from users
          where coach_id = $1 and role = 'athlete'
          order by full_name asc, id asc`,
        [request.user.id]
      )
    ]);
    return {
      ...state,
      note: note.rows[0]?.body ?? "",
      note_updated_at: note.rows[0]?.updated_at ?? null,
      weekly_focus: note.rows[0]?.weekly_focus ?? "",
      weekly_focus_updated_at: note.rows[0]?.weekly_focus_updated_at ?? null,
      roster: roster.rows.map((row) => ({
        id: Number(row.id),
        full_name: String(row.full_name),
        avatar_url: (row.avatar_url as string | null) ?? null
      }))
    };
  });

  app.put("/api/trainer/athletes/:id/weekly-focus", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const athleteId = Number((request.params as { id: string }).id);
    if (!(await ownsAthlete(request.user.id, athleteId))) return reply.code(404).send({ message: "Спортсмен не найден" });
    const body = z.object({ body: z.string().max(2000) }).parse(request.body).body.trim();
    const { rows } = await pool.query(
      `insert into coach_notes (athlete_id, coach_id, weekly_focus, weekly_focus_updated_at)
       values ($1, $2, $3, case when $3 = '' then null else now() end)
       on conflict (athlete_id, coach_id) do update
         set weekly_focus = excluded.weekly_focus,
             weekly_focus_updated_at = case when excluded.weekly_focus = '' then null else now() end
       returning weekly_focus, weekly_focus_updated_at`,
      [athleteId, request.user.id, body]
    );
    return {
      ok: true,
      weekly_focus: rows[0]?.weekly_focus ?? body,
      weekly_focus_updated_at: rows[0]?.weekly_focus_updated_at ?? null
    };
  });

  app.post("/api/trainer/athletes/:id/sync", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const athleteId = Number((request.params as { id: string }).id);
    if (!(await ownsAthlete(request.user.id, athleteId))) return reply.code(404).send({ message: "Спортсмен не найден" });
    const conn = await pool.query(
      `select icu_email is not null and icu_password is not null as has_credentials
         from intervals_connections where user_id = $1`,
      [athleteId]
    );
    if (!conn.rows[0]) {
      return reply.code(400).send({ message: "Часы спортсмена ещё не подключены к Intervals.icu" });
    }
    if (conn.rows[0].has_credentials) {
      try {
        await forceIntervalsAccountRefresh(athleteId);
      } catch {
        // Если подталкивание COROS не сработало, всё равно пробуем глубокий синк из Intervals.icu
      }
    }
    try {
      const result = await syncIntervalsLatestActivities(athleteId, { forceDeep: true });
      return { ok: true, ...result };
    } catch (error) {
      request.log.warn({ err: error, athleteId }, "trainer manual athlete sync failed");
      return reply.code(502).send({
        message: error instanceof Error ? error.message : "Не удалось обновить данные с часов"
      });
    }
  });

  // Пульс по тесту: макс. и/или пороговый; оба null — вернуть к intervals.icu / оценке по истории
  app.put("/api/trainer/athletes/:id/hr-zones", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const athleteId = Number((request.params as { id: string }).id);
    if (!(await ownsAthlete(request.user.id, athleteId))) return reply.code(404).send({ message: "Спортсмен не найден" });
    const body = z
      .object({ max_hr: z.number().int().min(140).max(230).nullable(), lthr: z.number().int().min(120).max(215).nullable() })
      .refine((v) => !(v.max_hr && v.lthr) || v.lthr < v.max_hr, { message: "Порог должен быть ниже максимального" })
      .parse(request.body);
    await pool.query(`update users set hr_max_coach = $2, hr_lthr_coach = $3 where id = $1`, [athleteId, body.max_hr, body.lthr]);
    return { ok: true, hr_zones: (await getAthleteZones([athleteId])).get(athleteId) ?? null };
  });

  // Пороговый темп: сек/км или null — сбросить к оценке по старту
  app.put("/api/trainer/athletes/:id/threshold", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const athleteId = Number((request.params as { id: string }).id);
    if (!(await ownsAthlete(request.user.id, athleteId))) return reply.code(404).send({ message: "Спортсмен не найден" });
    const { pace } = z.object({ pace: z.number().int().min(150).max(600).nullable() }).parse(request.body);
    if (pace === null) {
      await pool.query(`delete from athlete_thresholds where athlete_id = $1`, [athleteId]);
    } else {
      await pool.query(
        `insert into athlete_thresholds (athlete_id, pace_seconds_per_km, updated_by) values ($1, $2, $3)
         on conflict (athlete_id) do update set pace_seconds_per_km = excluded.pace_seconds_per_km,
           updated_by = excluded.updated_by, updated_at = now()`,
        [athleteId, pace, request.user.id]
      );
    }
    return { ok: true, threshold: await getThreshold(athleteId) };
  });

  app.put("/api/trainer/athletes/:id/note", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const athleteId = Number((request.params as { id: string }).id);
    if (!(await ownsAthlete(request.user.id, athleteId))) return reply.code(404).send({ message: "Спортсмен не найден" });
    const body = z.object({ body: z.string().max(4000) }).parse(request.body).body.trim();
    await pool.query(
      `insert into coach_notes (athlete_id, coach_id, body) values ($1, $2, $3)
       on conflict (athlete_id, coach_id) do update set body = excluded.body, updated_at = now()`,
      [athleteId, request.user.id, body]
    );
    return { ok: true, note: body };
  });

  app.get("/api/trainer/group-heatmap", { preHandler: requireAuth }, async (request) => {
    requireRole(request, ["trainer"]);
    const level = String((request.query as { level?: string }).level ?? "weeks");
    const allowed: HeatmapLevel[] = ["days", "weeks", "blocks", "months"];
    return getGroupHeatmap(request.user.id, (allowed as string[]).includes(level) ? (level as HeatmapLevel) : "weeks");
  });

  app.get("/api/trainer/dashboard", { preHandler: requireAuth }, async (request) => {
    requireRole(request, ["trainer"]);

    const [
      athletesResult,
      workoutsResult,
      summaryResult,
      connectedResult,
      leadersResult,
      reviewQueue,
      olderReviewQueue,
      feelings7dResult
    ] = await Promise.all([
      pool.query(
        `
          select u.id, u.full_name, u.username, u.avatar_url,
                 (select max(start_date) from workouts w where w.user_id = u.id) as last_workout_at,
                 ic.user_id is not null as sync_connected,
                 ic.last_synced_at,
                 nullif(btrim(ic.last_sync_error), '') as last_sync_error
          from users u
          left join intervals_connections ic on ic.user_id = u.id
          where u.role = 'athlete' and u.coach_id = $1
          order by u.full_name asc
        `,
        [request.user.id]
      ),
      pool.query(
        `
          select
            w.id,
            w.user_id,
            w.name,
            w.start_date,
            coalesce(wc.corrected_distance_meters, w.distance_meters) as distance_meters,
            coalesce(wc.corrected_moving_time_seconds, w.moving_time_seconds) as moving_time_seconds,
            ${averageHeartrateSql} as average_heartrate,
            coalesce(wc.corrected_average_speed, w.average_speed) as average_speed,
            u.full_name as athlete_name,
            u.avatar_url as athlete_avatar_url,
            ${REVIEW_DONE_SQL} as has_feedback,
            (w.start_date >= date_trunc('week', now())) as is_this_week
          from workouts w
          join users u on u.id = w.user_id
          left join workout_corrections wc on wc.workout_id = w.id
          where u.coach_id = $1
          order by w.start_date desc
          limit 20
        `,
        [request.user.id]
      ),
      pool.query<TrainerDashboardStatsRow>(
        `
          select
            count(distinct u.id) filter (where w.start_date >= date_trunc('week', now())) as week_active_athlete_count,
            coalesce(sum(coalesce(wc.corrected_distance_meters, w.distance_meters)) filter (where w.start_date >= date_trunc('week', now())), 0) as week_distance_meters,
            coalesce(sum(coalesce(wc.corrected_moving_time_seconds, w.moving_time_seconds)) filter (where w.start_date >= date_trunc('week', now())), 0) as week_moving_time_seconds,
            count(w.id) filter (where w.start_date >= date_trunc('week', now())) as week_workout_count,
            count(distinct u.id) filter (where w.start_date >= date_trunc('month', now())) as month_active_athlete_count,
            coalesce(sum(coalesce(wc.corrected_distance_meters, w.distance_meters)) filter (where w.start_date >= date_trunc('month', now())), 0) as month_distance_meters,
            coalesce(sum(coalesce(wc.corrected_moving_time_seconds, w.moving_time_seconds)) filter (where w.start_date >= date_trunc('month', now())), 0) as month_moving_time_seconds,
            count(w.id) filter (where w.start_date >= date_trunc('month', now())) as month_workout_count,
            count(distinct u.id) filter (where w.start_date >= date_trunc('year', now())) as year_active_athlete_count,
            coalesce(sum(coalesce(wc.corrected_distance_meters, w.distance_meters)) filter (where w.start_date >= date_trunc('year', now())), 0) as year_distance_meters,
            coalesce(sum(coalesce(wc.corrected_moving_time_seconds, w.moving_time_seconds)) filter (where w.start_date >= date_trunc('year', now())), 0) as year_moving_time_seconds,
            count(w.id) filter (where w.start_date >= date_trunc('year', now())) as year_workout_count,
            count(distinct u.id) filter (where w.id is not null) as all_time_active_athlete_count,
            coalesce(sum(coalesce(wc.corrected_distance_meters, w.distance_meters)), 0) as all_time_distance_meters,
            coalesce(sum(coalesce(wc.corrected_moving_time_seconds, w.moving_time_seconds)), 0) as all_time_moving_time_seconds,
            count(w.id) as all_time_workout_count
          from users u
          left join workouts w on w.user_id = u.id
          left join workout_corrections wc on wc.workout_id = w.id
          where u.role = 'athlete' and u.coach_id = $1
        `,
        [request.user.id]
      ),
      pool.query(
        `
          select count(*) as connected_count
          from users u
          where u.role = 'athlete' and u.coach_id = $1
            and exists (select 1 from intervals_connections ic where ic.user_id = u.id)
        `,
        [request.user.id]
      ),
      pool.query(
        `
          select
            u.id,
            u.full_name,
            u.username,
            u.avatar_url,
            coalesce(sum(coalesce(wc.corrected_distance_meters, w.distance_meters)), 0) as week_distance_meters,
            count(w.id) as week_workout_count
          from users u
          left join workouts w
            on w.user_id = u.id
           and w.start_date >= date_trunc('week', now())
          left join workout_corrections wc on wc.workout_id = w.id
          where u.role = 'athlete' and u.coach_id = $1
          group by u.id, u.full_name, u.username, u.avatar_url
          order by week_distance_meters desc, week_workout_count desc, u.full_name asc
          limit 3
        `,
        [request.user.id]
      ),
      getReviewQueue(request.user.id),
      getOlderUnreviewedWorkouts(request.user.id),
      pool.query(
        `
          select distinct on (u.id)
                 u.id as athlete_id,
                 u.full_name as athlete_name,
                 u.avatar_url as athlete_avatar_url,
                 w.id as workout_id,
                 w.name as workout_name,
                 w.start_date,
                 f.pain,
                 f.effort
            from workout_feelings f
            join workouts w on w.id = f.workout_id
            join users u on u.id = w.user_id
           where u.role = 'athlete' and u.coach_id = $1
             and w.start_date >= now() - interval '7 days'
             and (f.pain = 'light' or f.effort = 'hard')
           order by u.id, (f.pain = 'light') desc, w.start_date desc, w.id desc
        `,
        [request.user.id]
      )
    ]);

    const athleteIds = athletesResult.rows.map((row) => Number(row.id));
    const [volume, upcomingStarts, fitnessMap] = await Promise.all([
      getWeeklyVolume(athleteIds),
      getGroupUpcomingStarts(request.user.id),
      athleteIds.length ? getFitnessSummaries(athleteIds) : Promise.resolve(new Map())
    ]);

    type AttentionItem = {
      key: string;
      kind: "pain" | "hard" | "overload" | "sync";
      athlete_id: number;
      athlete_name: string;
      athlete_avatar_url: string | null;
      workout_id: number | null;
      subtitle: string;
      badge: string;
      tone: "danger" | "warn";
      can_sync: boolean;
    };
    const attention: AttentionItem[] = [];
    for (const row of feelings7dResult.rows) {
      const isPain = row.pain === "light";
      attention.push({
        key: `feel-${row.athlete_id}-${row.workout_id}`,
        kind: isPain ? "pain" : "hard",
        athlete_id: Number(row.athlete_id),
        athlete_name: String(row.athlete_name),
        athlete_avatar_url: (row.athlete_avatar_url as string | null) ?? null,
        workout_id: Number(row.workout_id),
        subtitle: `${row.workout_name} · ${isPain ? "отмечена боль" : "отмечено «тяжело»"}`,
        badge: isPain ? "Боль" : "Тяжело",
        tone: isPain ? "danger" : "warn",
        can_sync: false
      });
    }
    for (const athlete of athletesResult.rows) {
      const athleteId = Number(athlete.id);
      const fit = fitnessMap.get(athleteId);
      if (fit && (fit.zone === "overload" || fit.tsb <= -15 || fit.ramp7 > 6)) {
        const parts: string[] = [];
        if (fit.tsb <= -15 || fit.zone === "overload") parts.push(`свежесть ${fit.tsb > 0 ? `+${fit.tsb}` : fit.tsb}`);
        if (fit.ramp7 > 6) parts.push(`рост формы +${fit.ramp7} за нед.`);
        attention.push({
          key: `fit-${athleteId}`,
          kind: "overload",
          athlete_id: athleteId,
          athlete_name: String(athlete.full_name),
          athlete_avatar_url: (athlete.avatar_url as string | null) ?? null,
          workout_id: null,
          subtitle: parts.join(" · "),
          badge: fit.zone === "overload" ? "Перегруз" : "Нагрузка",
          tone: fit.zone === "overload" ? "danger" : "warn",
          can_sync: false
        });
      }
      const syncStale =
        Boolean(athlete.sync_connected) &&
        (!athlete.last_synced_at || Date.now() - new Date(athlete.last_synced_at).getTime() > 24 * 3600 * 1000);
      if (athlete.last_sync_error || syncStale) {
        attention.push({
          key: `sync-${athleteId}`,
          kind: "sync",
          athlete_id: athleteId,
          athlete_name: String(athlete.full_name),
          athlete_avatar_url: (athlete.avatar_url as string | null) ?? null,
          workout_id: null,
          subtitle: athlete.last_sync_error ? "Сбой синхронизации часов" : "Часы не обновлялись больше суток",
          badge: "Часы",
          tone: "warn",
          can_sync: Boolean(athlete.sync_connected)
        });
      }
    }

    const summary = summaryResult.rows[0];

    return {
      athletes: athletesResult.rows,
      attention,
      recentWorkouts: workoutsResult.rows,
      connectedAthletesCount: Number(connectedResult.rows[0]?.connected_count ?? 0),
      feedback: {
        pendingCount: reviewQueue.length,
        olderPendingCount: olderReviewQueue.length,
        oldestPendingAt: reviewQueue.reduce<Date | null>(
          (oldest, row) => !oldest || row.start_date < oldest ? row.start_date : oldest, null
        ),
        preview: reviewQueue.slice(0, 3).map(({ reply_body, reply_at, ...workout }) => ({
          ...workout,
          has_reply: Boolean(reply_at)
        }))
      },
      upcomingStarts,
      groupWeeks: {
        weekStarts: volume.weekStarts,
        athletes: athletesResult.rows.map((row) => ({
          id: Number(row.id),
          distances: volume.byUser.get(Number(row.id)) ?? []
        }))
      },
      stats: {
        week: {
          athlete_count: athletesResult.rows.length,
          active_athlete_count: Number(summary?.week_active_athlete_count ?? 0),
          workout_count: Number(summary?.week_workout_count ?? 0),
          distance_meters: Number(summary?.week_distance_meters ?? 0),
          moving_time_seconds: Number(summary?.week_moving_time_seconds ?? 0)
        },
        month: {
          athlete_count: athletesResult.rows.length,
          active_athlete_count: Number(summary?.month_active_athlete_count ?? 0),
          workout_count: Number(summary?.month_workout_count ?? 0),
          distance_meters: Number(summary?.month_distance_meters ?? 0),
          moving_time_seconds: Number(summary?.month_moving_time_seconds ?? 0)
        },
        year: {
          athlete_count: athletesResult.rows.length,
          active_athlete_count: Number(summary?.year_active_athlete_count ?? 0),
          workout_count: Number(summary?.year_workout_count ?? 0),
          distance_meters: Number(summary?.year_distance_meters ?? 0),
          moving_time_seconds: Number(summary?.year_moving_time_seconds ?? 0)
        },
        allTime: {
          athlete_count: athletesResult.rows.length,
          active_athlete_count: Number(summary?.all_time_active_athlete_count ?? 0),
          workout_count: Number(summary?.all_time_workout_count ?? 0),
          distance_meters: Number(summary?.all_time_distance_meters ?? 0),
          moving_time_seconds: Number(summary?.all_time_moving_time_seconds ?? 0)
        }
      },
      topAthletesThisWeek: leadersResult.rows.map((row) => ({
        id: Number(row.id),
        full_name: row.full_name,
        username: row.username,
        avatar_url: row.avatar_url,
        week_distance_meters: Number(row.week_distance_meters ?? 0),
        week_workout_count: Number(row.week_workout_count ?? 0)
      }))
    };
  });

  app.get("/api/trainer/athletes/:id/trends", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const params = request.params as { id: string };
    const athleteId = Number(params.id);
    const { rows } = await pool.query(
      `select id from users where id = $1 and coach_id = $2 and role = 'athlete'`,
      [athleteId, request.user.id]
    );
    if (!rows[0]) {
      return reply.code(404).send({ message: "Спортсмен не найден" });
    }
    return getAthleteTrends(athleteId);
  });

  app.get("/api/trainer/athletes/:id", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const params = request.params as { id: string };
    const athleteId = Number(params.id);
    const query = workoutCursorQuerySchema.parse(request.query);
    if (hasPartialCursor(query)) {
      return reply.code(400).send({ message: "Invalid workout cursor" });
    }
    const beforeDate = query.beforeDate ?? null;
    const beforeId = query.beforeId ?? null;
    const hasCursor = beforeDate !== null && beforeId !== null;

    const athleteResult = await pool.query(
      `
        select
          u.id,
          u.full_name,
          u.username,
          u.avatar_url,
          ic.connected_at as connected_at,
          ic.last_synced_at as last_synced_at,
          nullif(btrim(ic.last_sync_error), '') as last_sync_error,
          case when ic.user_id is not null then 'intervals' end as provider
        from users u
        left join intervals_connections ic on ic.user_id = u.id
        where u.id = $1 and u.coach_id = $2 and u.role = 'athlete'
      `,
      [athleteId, request.user.id]
    );

    if (!athleteResult.rows[0]) {
      return reply.code(404).send({ message: "Спортсмен не найден" });
    }

    const workoutRowExtrasSql = `
      ${REVIEW_DONE_SQL} as has_feedback,
      ${HAS_COACH_FEEDBACK_SQL} as has_coach_comment,
      f.effort as feeling_effort,
      f.pain as feeling_pain,
      exists (
        select 1
          from (
            select c.author_id, c.created_at
              from workout_comments c
             where c.workout_id = w.id and c.is_private
             order by c.created_at desc, c.id desc
             limit 1
          ) lc
         where lc.author_id = w.user_id
           and not exists (
             select 1 from review_skips rs
              where rs.workout_id = w.id and rs.coach_id = u.coach_id and rs.skipped_at >= lc.created_at
           )
      ) as has_unread_reply,
      exists (select 1 from race_results r where r.workout_id = w.id and r.status = 'finished') as is_race
    `;

    const [workoutsResult, statsResult] = await Promise.all([
      hasCursor
        ? pool.query(
            `
              select
                w.id,
                w.name,
                w.sport_type,
                w.start_date,
                coalesce(wc.corrected_distance_meters, w.distance_meters) as distance_meters,
                coalesce(wc.corrected_moving_time_seconds, w.moving_time_seconds) as moving_time_seconds,
                coalesce(wc.corrected_elevation_gain, w.elevation_gain) as elevation_gain,
                coalesce(wc.corrected_average_speed, w.average_speed) as average_speed,
                ${averageHeartrateSql} as average_heartrate,
                ${workoutRowExtrasSql}
              from workouts w
              join users u on u.id = w.user_id
              left join workout_corrections wc on wc.workout_id = w.id
              left join workout_feelings f on f.workout_id = w.id
              where w.user_id = $1
                and (
                  w.start_date < $2::timestamptz
                  or (w.start_date = $2::timestamptz and w.id < $3)
                )
              order by w.start_date desc, w.id desc
              limit $4
            `,
            [athleteId, beforeDate, beforeId, ATHLETE_WORKOUTS_PAGE_SIZE]
          )
        : pool.query(
            `
              select
                w.id,
                w.name,
                w.sport_type,
                w.start_date,
                coalesce(wc.corrected_distance_meters, w.distance_meters) as distance_meters,
                coalesce(wc.corrected_moving_time_seconds, w.moving_time_seconds) as moving_time_seconds,
                coalesce(wc.corrected_elevation_gain, w.elevation_gain) as elevation_gain,
                coalesce(wc.corrected_average_speed, w.average_speed) as average_speed,
                ${averageHeartrateSql} as average_heartrate,
                ${workoutRowExtrasSql}
              from workouts w
              join users u on u.id = w.user_id
              left join workout_corrections wc on wc.workout_id = w.id
              left join workout_feelings f on f.workout_id = w.id
              where w.user_id = $1
              order by w.start_date desc, w.id desc
              limit $2
            `,
            [athleteId, ATHLETE_WORKOUTS_PAGE_SIZE]
          ),
      pool.query<AthleteStatsRow>(
        `
          select
            coalesce(sum(coalesce(wc.corrected_distance_meters, w.distance_meters)) filter (where w.start_date >= date_trunc('week', now())), 0) as week_distance_meters,
            coalesce(sum(coalesce(wc.corrected_moving_time_seconds, w.moving_time_seconds)) filter (where w.start_date >= date_trunc('week', now())), 0) as week_moving_time_seconds,
            coalesce(sum(coalesce(wc.corrected_elevation_gain, w.elevation_gain)) filter (where w.start_date >= date_trunc('week', now())), 0) as week_elevation_gain,
            count(*) filter (where w.start_date >= date_trunc('week', now())) as week_workout_count,
            coalesce(sum(coalesce(wc.corrected_distance_meters, w.distance_meters)) filter (where w.start_date >= date_trunc('month', now())), 0) as month_distance_meters,
            coalesce(sum(coalesce(wc.corrected_moving_time_seconds, w.moving_time_seconds)) filter (where w.start_date >= date_trunc('month', now())), 0) as month_moving_time_seconds,
            coalesce(sum(coalesce(wc.corrected_elevation_gain, w.elevation_gain)) filter (where w.start_date >= date_trunc('month', now())), 0) as month_elevation_gain,
            count(*) filter (where w.start_date >= date_trunc('month', now())) as month_workout_count,
            coalesce(sum(coalesce(wc.corrected_distance_meters, w.distance_meters)) filter (where w.start_date >= date_trunc('year', now())), 0) as year_distance_meters,
            coalesce(sum(coalesce(wc.corrected_moving_time_seconds, w.moving_time_seconds)) filter (where w.start_date >= date_trunc('year', now())), 0) as year_moving_time_seconds,
            coalesce(sum(coalesce(wc.corrected_elevation_gain, w.elevation_gain)) filter (where w.start_date >= date_trunc('year', now())), 0) as year_elevation_gain,
            count(*) filter (where w.start_date >= date_trunc('year', now())) as year_workout_count,
            coalesce(sum(coalesce(wc.corrected_distance_meters, w.distance_meters)), 0) as all_time_distance_meters,
            coalesce(sum(coalesce(wc.corrected_moving_time_seconds, w.moving_time_seconds)), 0) as all_time_moving_time_seconds,
            coalesce(sum(coalesce(wc.corrected_elevation_gain, w.elevation_gain)), 0) as all_time_elevation_gain,
            count(*) as all_time_workout_count
          from workouts w
          left join workout_corrections wc on wc.workout_id = w.id
          where w.user_id = $1
        `,
        [athleteId]
      )
    ]);

    const workouts = workoutsResult.rows;
    const stats = statsResult.rows[0];
    return {
      athlete: athleteResult.rows[0],
      stats: {
        week: {
          distance_meters: Number(stats?.week_distance_meters ?? 0),
          moving_time_seconds: Number(stats?.week_moving_time_seconds ?? 0),
          elevation_gain: Number(stats?.week_elevation_gain ?? 0),
          workout_count: Number(stats?.week_workout_count ?? 0)
        },
        month: {
          distance_meters: Number(stats?.month_distance_meters ?? 0),
          moving_time_seconds: Number(stats?.month_moving_time_seconds ?? 0),
          elevation_gain: Number(stats?.month_elevation_gain ?? 0),
          workout_count: Number(stats?.month_workout_count ?? 0)
        },
        year: {
          distance_meters: Number(stats?.year_distance_meters ?? 0),
          moving_time_seconds: Number(stats?.year_moving_time_seconds ?? 0),
          elevation_gain: Number(stats?.year_elevation_gain ?? 0),
          workout_count: Number(stats?.year_workout_count ?? 0)
        },
        allTime: {
          distance_meters: Number(stats?.all_time_distance_meters ?? 0),
          moving_time_seconds: Number(stats?.all_time_moving_time_seconds ?? 0),
          elevation_gain: Number(stats?.all_time_elevation_gain ?? 0),
          workout_count: Number(stats?.all_time_workout_count ?? 0)
        }
      },
      workouts,
      nextCursor: buildNextCursor(workouts as Array<{ id: number; start_date: string }>, ATHLETE_WORKOUTS_PAGE_SIZE)
    };
  });

  app.get("/api/trainer/workouts/:id", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const params = request.params as { id: string };
    const workoutId = Number(params.id);

    const workoutResult = await pool.query(
      `
        select w.*, u.full_name as athlete_name, u.id as athlete_id, u.avatar_url as athlete_avatar_url
        from workouts w
        join users u on u.id = w.user_id
        where w.id = $1 and u.coach_id = $2
      `,
      [workoutId, request.user.id]
    );

    if (!workoutResult.rows[0]) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }

    const lapsResult = await pool.query(
      `select * from workout_laps where workout_id = $1 order by id asc`,
      [workoutId]
    );

    const streams = await getStoredActivityStreams(workoutId);

    const correction = await getActiveWorkoutCorrection(workoutId);
    const correctedView = applyWorkoutCorrectionToView(
      workoutResult.rows[0],
      lapsResult.rows,
      streams,
      correction
    );

    return {
      ...correctedView,
      feeling: await getWorkoutFeeling(workoutId),
      hr_zones: (await getAthleteZones([Number(workoutResult.rows[0].athlete_id)])).get(Number(workoutResult.rows[0].athlete_id)) ?? null
    };
  });

  app.delete("/api/trainer/workouts/:id", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const params = request.params as { id: string };
    const workoutId = Number(params.id);

    const existingWorkoutResult = await pool.query(
      `
        select w.user_id, w.source, w.source_activity_id, w.strava_activity_id
        from workouts w
        join users u on u.id = w.user_id
        where w.id = $1
          and u.coach_id = $2
      `,
      [workoutId, request.user.id]
    );
    const existingWorkout = existingWorkoutResult.rows[0];

    if (!existingWorkout) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }

    await markWorkoutDeleted(existingWorkout);

    const { rowCount } = await pool.query(
      `
        delete from workouts w
        using users u
        where w.id = $1
          and w.user_id = u.id
          and u.coach_id = $2
      `,
      [workoutId, request.user.id]
    );

    if (rowCount === 0) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }

    return { ok: true };
  });

  app.put("/api/trainer/workouts/:id/name", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const params = request.params as { id: string };
    const body = workoutRenameSchema.parse(request.body);
    const workoutId = Number(params.id);

    const result = await pool.query(
      `
        update workouts w
        set name = $3,
            custom_name = $3
        from users u
        where w.id = $1
          and w.user_id = u.id
          and u.coach_id = $2
        returning w.name
      `,
      [workoutId, request.user.id, body.name]
    );

    if (!result.rows[0]) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }

    return { ok: true, name: result.rows[0].name };
  });

  // старый «комментарий тренера» — теперь просто сообщение тренера в личную переписку
  app.put("/api/trainer/workouts/:id/comment", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const workoutId = Number((request.params as { id: string }).id);
    const body = request.body as { coachComment?: unknown };
    const text = typeof body?.coachComment === "string" ? body.coachComment.trim().slice(0, 1000) : "";
    if (!(await trainerOwnsWorkout(request.user.id, workoutId))) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }
    if (text) {
      await addWorkoutComment(workoutId, request.user.id, text, "coach");
      void notifyAthleteAboutCoachMessage(workoutId, text).catch((error) => request.log.warn({ err: error }, "athlete notification failed"));
    }
    return { ok: true, coachComment: null };
  });

  app.post("/api/trainer/workouts/:id/gps-fix/preview", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const params = request.params as { id: string };
    const workoutId = Number(params.id);

    const workoutResult = await pool.query(
      `
        select w.*
        from workouts w
        join users u on u.id = w.user_id
        where w.id = $1 and u.coach_id = $2
      `,
      [workoutId, request.user.id]
    );

    const workout = workoutResult.rows[0];
    if (!workout) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }

    const lapsResult = await pool.query(
      `select * from workout_laps where workout_id = $1 order by id asc`,
      [workoutId]
    );
    const streams = await getStoredActivityStreams(workoutId);
    const athleteProfile = await buildAthleteCadenceProfile(workout.user_id as number, workoutId);

    const preview = buildGpsFixPreview(workout, lapsResult.rows, streams, athleteProfile);
    if (!preview) {
      return reply.code(400).send({ message: "Явных GPS-скачков не найдено" });
    }

    return {
      ok: true,
      preview: {
        removedSegments: preview.removedSegments,
        metadata: preview.metadata,
        before: {
          distance_meters: workout.distance_meters,
          moving_time_seconds: workout.moving_time_seconds,
          average_speed: workout.average_speed,
          elevation_gain: workout.elevation_gain
        },
        after: preview.correctedWorkout
      }
    };
  });

  app.post("/api/trainer/workouts/:id/gps-fix/apply", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const params = request.params as { id: string };
    const workoutId = Number(params.id);

    const workoutResult = await pool.query(
      `
        select w.*
        from workouts w
        join users u on u.id = w.user_id
        where w.id = $1 and u.coach_id = $2
      `,
      [workoutId, request.user.id]
    );

    const workout = workoutResult.rows[0];
    if (!workout) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }

    const lapsResult = await pool.query(
      `select * from workout_laps where workout_id = $1 order by id asc`,
      [workoutId]
    );
    const streams = await getStoredActivityStreams(workoutId);
    const athleteProfile = await buildAthleteCadenceProfile(workout.user_id as number, workoutId);

    const preview = buildGpsFixPreview(workout, lapsResult.rows, streams, athleteProfile);
    if (!preview) {
      return reply.code(400).send({ message: "Явных GPS-скачков не найдено" });
    }

    await upsertWorkoutCorrection(workoutId, request.user.id, "gps_autofix", preview);
    await refreshWorkoutAnalysis(workoutId);
    const correction = await getActiveWorkoutCorrection(workoutId);
    const correctedView = applyWorkoutCorrectionToView(workout, lapsResult.rows, streams, correction);

    return {
      ok: true,
      workout: correctedView.workout,
      laps: correctedView.laps,
      streams: correctedView.streams
    };
  });

  app.delete("/api/trainer/workouts/:id/gps-fix", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const params = request.params as { id: string };
    const workoutId = Number(params.id);

    const ownershipResult = await pool.query(
      `
        select w.id
        from workouts w
        join users u on u.id = w.user_id
        where w.id = $1 and u.coach_id = $2
      `,
      [workoutId, request.user.id]
    );

    if (!ownershipResult.rows[0]) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }

    await deleteWorkoutCorrection(workoutId);
    await refreshWorkoutAnalysis(workoutId);
    return { ok: true };
  });

  app.post("/api/trainer/workouts/:id/distance-fix/preview", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const params = request.params as { id: string };
    const body = workoutDistanceFixSchema.parse(request.body);
    const workoutId = Number(params.id);

    const workoutResult = await pool.query(
      `
        select w.*
        from workouts w
        join users u on u.id = w.user_id
        where w.id = $1 and u.coach_id = $2
      `,
      [workoutId, request.user.id]
    );

    const workout = workoutResult.rows[0];
    if (!workout) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }

    const lapsResult = await pool.query(
      `select * from workout_laps where workout_id = $1 order by id asc`,
      [workoutId]
    );
    const streams = await getStoredActivityStreams(workoutId);
    const correction = await getActiveWorkoutCorrection(workoutId);
    const correctedView = applyWorkoutCorrectionToView(workout, lapsResult.rows, streams, correction);
    const currentWorkout = correctedView.workout as typeof workout & {
      distance_meters: number;
      moving_time_seconds: number;
      elapsed_time_seconds: number;
      elevation_gain: number;
      average_speed: number | null;
      average_heartrate: number | null;
      max_heartrate: number | null;
    };

    const preview = buildManualDistancePreview(
      currentWorkout,
      correctedView.streams,
      Math.round(body.distanceKm * 1000)
    );
    if (!preview) {
      return reply.code(400).send({ message: "Не удалось построить предпросмотр для новой дистанции" });
    }

    return {
      ok: true,
      preview: {
        before: {
          distance_meters: currentWorkout.distance_meters,
          moving_time_seconds: currentWorkout.moving_time_seconds,
          average_speed: currentWorkout.average_speed,
          elevation_gain: currentWorkout.elevation_gain
        },
        after: preview.correctedWorkout,
        splitCount: preview.correctedLaps.length
      }
    };
  });

  app.post("/api/trainer/workouts/:id/distance-fix/apply", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const params = request.params as { id: string };
    const body = workoutDistanceFixSchema.parse(request.body);
    const workoutId = Number(params.id);

    const workoutResult = await pool.query(
      `
        select w.*
        from workouts w
        join users u on u.id = w.user_id
        where w.id = $1 and u.coach_id = $2
      `,
      [workoutId, request.user.id]
    );

    const workout = workoutResult.rows[0];
    if (!workout) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }

    const lapsResult = await pool.query(
      `select * from workout_laps where workout_id = $1 order by id asc`,
      [workoutId]
    );
    const streams = await getStoredActivityStreams(workoutId);
    const correction = await getActiveWorkoutCorrection(workoutId);
    const correctedView = applyWorkoutCorrectionToView(workout, lapsResult.rows, streams, correction);
    const currentWorkout = correctedView.workout as typeof workout & {
      distance_meters: number;
      moving_time_seconds: number;
      elapsed_time_seconds: number;
      elevation_gain: number;
      average_speed: number | null;
      average_heartrate: number | null;
      max_heartrate: number | null;
    };

    const preview = buildManualDistancePreview(
      currentWorkout,
      correctedView.streams,
      Math.round(body.distanceKm * 1000)
    );
    if (!preview) {
      return reply.code(400).send({ message: "Не удалось применить новую дистанцию" });
    }

    await upsertWorkoutCorrection(workoutId, request.user.id, "manual_distance", preview);
    await refreshWorkoutAnalysis(workoutId);
    const updatedCorrection = await getActiveWorkoutCorrection(workoutId);
    const finalView = applyWorkoutCorrectionToView(workout, lapsResult.rows, streams, updatedCorrection);

    return {
      ok: true,
      workout: finalView.workout,
      laps: finalView.laps,
      streams: finalView.streams
    };
  });

  app.post("/api/trainer/workouts/:id/time-fix/preview", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const params = request.params as { id: string };
    const body = workoutTimeFixSchema.parse(request.body);
    const workoutId = Number(params.id);

    const workoutResult = await pool.query(
      `
        select w.*
        from workouts w
        join users u on u.id = w.user_id
        where w.id = $1 and u.coach_id = $2
      `,
      [workoutId, request.user.id]
    );

    const workout = workoutResult.rows[0];
    if (!workout) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }

    const lapsResult = await pool.query(
      `select * from workout_laps where workout_id = $1 order by id asc`,
      [workoutId]
    );
    const streams = await getStoredActivityStreams(workoutId);
    const correction = await getActiveWorkoutCorrection(workoutId);
    const correctedView = applyWorkoutCorrectionToView(workout, lapsResult.rows, streams, correction);
    const currentWorkout = correctedView.workout as typeof workout & {
      distance_meters: number;
      moving_time_seconds: number;
      elapsed_time_seconds: number;
      elevation_gain: number;
      average_speed: number | null;
      average_heartrate: number | null;
      max_heartrate: number | null;
    };

    const preview = buildManualTimePreview(
      currentWorkout,
      correctedView.streams,
      body.movingTimeSeconds
    );
    if (!preview) {
      return reply.code(400).send({ message: "Не удалось построить предпросмотр для нового времени" });
    }

    return {
      ok: true,
      preview: {
        before: {
          distance_meters: currentWorkout.distance_meters,
          moving_time_seconds: currentWorkout.moving_time_seconds,
          average_speed: currentWorkout.average_speed,
          elevation_gain: currentWorkout.elevation_gain
        },
        after: preview.correctedWorkout,
        splitCount: preview.correctedLaps.length
      }
    };
  });

  app.post("/api/trainer/workouts/:id/time-fix/apply", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const params = request.params as { id: string };
    const body = workoutTimeFixSchema.parse(request.body);
    const workoutId = Number(params.id);

    const workoutResult = await pool.query(
      `
        select w.*
        from workouts w
        join users u on u.id = w.user_id
        where w.id = $1 and u.coach_id = $2
      `,
      [workoutId, request.user.id]
    );

    const workout = workoutResult.rows[0];
    if (!workout) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }

    const lapsResult = await pool.query(
      `select * from workout_laps where workout_id = $1 order by id asc`,
      [workoutId]
    );
    const streams = await getStoredActivityStreams(workoutId);
    const correction = await getActiveWorkoutCorrection(workoutId);
    const correctedView = applyWorkoutCorrectionToView(workout, lapsResult.rows, streams, correction);
    const currentWorkout = correctedView.workout as typeof workout & {
      distance_meters: number;
      moving_time_seconds: number;
      elapsed_time_seconds: number;
      elevation_gain: number;
      average_speed: number | null;
      average_heartrate: number | null;
      max_heartrate: number | null;
    };

    const preview = buildManualTimePreview(
      currentWorkout,
      correctedView.streams,
      body.movingTimeSeconds
    );
    if (!preview) {
      return reply.code(400).send({ message: "Не удалось применить новое время" });
    }

    await upsertWorkoutCorrection(workoutId, request.user.id, "manual_time", preview);
    await refreshWorkoutAnalysis(workoutId);
    const updatedCorrection = await getActiveWorkoutCorrection(workoutId);
    const finalView = applyWorkoutCorrectionToView(workout, lapsResult.rows, streams, updatedCorrection);

    return {
      ok: true,
      workout: finalView.workout,
      laps: finalView.laps,
      streams: finalView.streams
    };
  });

  app.post("/api/trainer/workouts/:id/trim/preview", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const params = request.params as { id: string };
    const body = workoutTrimSchema.parse(request.body);
    const workoutId = Number(params.id);

    const workoutResult = await pool.query(
      `
        select w.*
        from workouts w
        join users u on u.id = w.user_id
        where w.id = $1 and u.coach_id = $2
      `,
      [workoutId, request.user.id]
    );

    const workout = workoutResult.rows[0];
    if (!workout) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }

    const lapsResult = await pool.query(
      `select * from workout_laps where workout_id = $1 order by id asc`,
      [workoutId]
    );
    const streams = await getStoredActivityStreams(workoutId);
    const correction = await getActiveWorkoutCorrection(workoutId);
    const correctedView = applyWorkoutCorrectionToView(workout, lapsResult.rows, streams, correction);
    const currentWorkout = correctedView.workout as typeof workout & {
      distance_meters: number;
      moving_time_seconds: number;
      elapsed_time_seconds: number;
      elevation_gain: number;
      average_speed: number | null;
      average_heartrate: number | null;
      max_heartrate: number | null;
    };

    // После удаления скачков круги уже привязаны к исправленному треку.
    // Если сохранились только сплиты без индексов, buildTrimPreview построит их заново.
    const trimLaps = correctedView.laps.map((lap) => ({
      ...lap, start_index: lap.start_index ?? null, end_index: lap.end_index ?? null
    }));
    const preview = buildTrimPreview(
      currentWorkout,
      trimLaps,
      correctedView.streams,
      Math.round(body.startKm * 1000),
      Math.round(body.endKm * 1000)
    );
    if (!preview) {
      return reply.code(400).send({ message: "Не удалось обрезать: проверь границы отрезка" });
    }

    return {
      ok: true,
      preview: {
        before: {
          distance_meters: currentWorkout.distance_meters,
          moving_time_seconds: currentWorkout.moving_time_seconds,
          average_speed: currentWorkout.average_speed,
          elevation_gain: currentWorkout.elevation_gain
        },
        after: preview.correctedWorkout,
        splitCount: preview.correctedLaps.length
      }
    };
  });

  app.post("/api/trainer/workouts/:id/trim/apply", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const params = request.params as { id: string };
    const body = workoutTrimSchema.parse(request.body);
    const workoutId = Number(params.id);

    const workoutResult = await pool.query(
      `
        select w.*
        from workouts w
        join users u on u.id = w.user_id
        where w.id = $1 and u.coach_id = $2
      `,
      [workoutId, request.user.id]
    );

    const workout = workoutResult.rows[0];
    if (!workout) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }

    const lapsResult = await pool.query(
      `select * from workout_laps where workout_id = $1 order by id asc`,
      [workoutId]
    );
    const streams = await getStoredActivityStreams(workoutId);
    const correction = await getActiveWorkoutCorrection(workoutId);
    const correctedView = applyWorkoutCorrectionToView(workout, lapsResult.rows, streams, correction);
    const currentWorkout = correctedView.workout as typeof workout & {
      distance_meters: number;
      moving_time_seconds: number;
      elapsed_time_seconds: number;
      elevation_gain: number;
      average_speed: number | null;
      average_heartrate: number | null;
      max_heartrate: number | null;
    };

    const trimLaps = correctedView.laps.map((lap) => ({
      ...lap, start_index: lap.start_index ?? null, end_index: lap.end_index ?? null
    }));
    const preview = buildTrimPreview(
      currentWorkout,
      trimLaps,
      correctedView.streams,
      Math.round(body.startKm * 1000),
      Math.round(body.endKm * 1000)
    );
    if (!preview) {
      return reply.code(400).send({ message: "Не удалось обрезать: проверь границы отрезка" });
    }

    await upsertWorkoutCorrection(workoutId, request.user.id, "trim", preview);
    await refreshWorkoutAnalysis(workoutId);
    const updatedCorrection = await getActiveWorkoutCorrection(workoutId);
    const finalView = applyWorkoutCorrectionToView(workout, lapsResult.rows, streams, updatedCorrection);

    return {
      ok: true,
      workout: finalView.workout,
      laps: finalView.laps,
      streams: finalView.streams
    };
  });

  // Лента команды для тренера — те же карточки, что у атлетов
  // Пробежки за период (тап по клетке/колонке тепловой карты): весь клуб или один спортсмен
  app.get("/api/trainer/runs", { preHandler: requireAuth }, async (request) => {
    requireRole(request, ["trainer"]);
    const q = z
      .object({ from: z.string().datetime(), to: z.string().datetime(), athlete: z.coerce.number().int().positive().optional() })
      .parse(request.query);
    const { rows } = await pool.query(
      `select w.id, w.name, w.start_date, u.id as athlete_id, u.full_name as athlete_name, u.avatar_url,
              coalesce(wc.corrected_distance_meters, w.distance_meters)::float8 as distance_meters,
              coalesce(wc.corrected_moving_time_seconds, w.moving_time_seconds, 0)::float8 as moving_time_seconds,
              coalesce(wc.corrected_elevation_gain, w.elevation_gain, 0)::float8 as elevation_gain,
              ${averageHeartrateSql} as average_heartrate
       from workouts w
       join users u on u.id = w.user_id
       left join workout_corrections wc on wc.workout_id = w.id
       where u.coach_id = $1 and u.role = 'athlete' and w.start_date >= $2 and w.start_date < $3
         and ($4::int is null or u.id = $4)
       order by w.start_date desc, w.id desc`,
      [request.user.id, q.from, q.to, q.athlete ?? null]
    );
    const zones = await getWorkoutZoneSeconds(rows.map((row) => Number(row.id)));
    return {
      runs: rows.map((row) => ({ ...row, zone_seconds: zones.get(Number(row.id)) ?? null }))
    };
  });

  app.get("/api/trainer/feed", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const query = workoutCursorQuerySchema.parse(request.query);
    if (hasPartialCursor(query)) {
      return reply.code(400).send({ message: "Invalid feed cursor" });
    }
    const cursor =
      query.beforeDate && query.beforeId
        ? { beforeDate: query.beforeDate, beforeId: query.beforeId }
        : null;
    return getTrainerFeed(request.user.id, cursor);
  });

  app.post("/api/trainer/workouts/:id/like", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const workoutId = Number((request.params as { id: string }).id);
    if (!(await trainerOwnsWorkout(request.user.id, workoutId))) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }
    await pool.query(
      `insert into workout_likes (workout_id, user_id) values ($1, $2)
       on conflict (workout_id, user_id) do nothing`,
      [workoutId, request.user.id]
    );
    return { ok: true, ...(await getWorkoutLikeState(workoutId, request.user.id)) };
  });

  app.delete("/api/trainer/workouts/:id/like", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const workoutId = Number((request.params as { id: string }).id);
    if (!(await trainerOwnsWorkout(request.user.id, workoutId))) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }
    await pool.query(
      `delete from workout_likes where workout_id = $1 and user_id = $2`,
      [workoutId, request.user.id]
    );
    return { ok: true, ...(await getWorkoutLikeState(workoutId, request.user.id)) };
  });

  app.get("/api/trainer/workouts/:id/likes", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const workoutId = Number((request.params as { id: string }).id);
    if (!(await trainerOwnsWorkout(request.user.id, workoutId))) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }
    return { likers: await getWorkoutLikers(workoutId) };
  });

  app.get("/api/trainer/workouts/:id/comments", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const workoutId = Number((request.params as { id: string }).id);
    const { channel } = commentChannelQuery.parse(request.query);
    if (!(await trainerOwnsWorkout(request.user.id, workoutId))) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }
    return { comments: await listWorkoutComments(workoutId, request.user.id, true, channel) };
  });

  app.post("/api/trainer/workouts/:id/comments", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const workoutId = Number((request.params as { id: string }).id);
    const body = workoutCommentSchema.parse(request.body);
    if (!(await trainerOwnsWorkout(request.user.id, workoutId))) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }
    await addWorkoutComment(workoutId, request.user.id, body.body, body.channel);
    if (body.channel === "coach") {
      void notifyAthleteAboutCoachMessage(workoutId, body.body).catch((error) => request.log.warn({ err: error }, "athlete notification failed"));
    }
    return { ok: true, comments: await listWorkoutComments(workoutId, request.user.id, true, body.channel) };
  });

  // Тренер модерирует: удаляет любой комментарий на тренировках своих атлетов
  app.delete("/api/trainer/comments/:id", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["trainer"]);
    const commentId = Number((request.params as { id: string }).id);
    const { rowCount } = await pool.query(
      `
        delete from workout_comments c
        using workouts w, users u
        where c.id = $1
          and w.id = c.workout_id
          and u.id = w.user_id
          and (u.coach_id = $2 or c.author_id = $2)
      `,
      [commentId, request.user.id]
    );
    if (rowCount === 0) {
      return reply.code(404).send({ message: "Комментарий не найден" });
    }
    return { ok: true };
  });
}
