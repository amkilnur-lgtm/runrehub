import { averageHeartrateSql } from "../lib/workout-fields.js";
import { getAthleteZones } from "../lib/hr-zones.js";
import { FastifyInstance } from "fastify";
import { z } from "zod";

import { getAthleteTrends } from "../lib/athlete-trends.js";
import { requireAuth, requireRole } from "../lib/auth.js";
import { buildStoryCardPng } from "../lib/telegram-notifications.js";
import { holidayYear } from "../lib/story-season.js";
import { buildYearStoryPng, getAthleteYear } from "../lib/athlete-year.js";
import { signMonthStoryLink, signStoryLink, signYearStoryLink } from "../lib/story-links.js";
import { buildMonthStoryPng, getAthleteMonth, isCompletedMonth, lastCompletedMonth } from "../lib/athlete-month.js";
import { getFitnessSummaries } from "../lib/fitness.js";
import { getWorkoutFeeling, saveWorkoutFeeling, workoutFeelingSchema } from "../lib/workout-feeling.js";
import { pool } from "../lib/db.js";
import { escapeTelegramHtml, isTelegramConfigured, sendTelegramAppLink } from "../lib/telegram.js";
import { config } from "../config.js";
import { getTeammateProfile } from "../lib/teammate-profile.js";
import { getClub, getClubEvents } from "../lib/club.js";
import { buildNextCursor, hasPartialCursor } from "../lib/pagination.js";
import {
  downsampleRoute,
  addWorkoutComment,
  getAthleteFeed,
  getAthleteOverview,
  getTeammateFeed,
  getGroupLeaderboard,
  getGroupLeaders,
  getWorkoutLikers,
  getWorkoutLikeState,
  isAthleteInGroup,
  isWorkoutInGroup,
  listWorkoutComments
} from "../lib/social.js";
import { getStoredActivityStreams, markWorkoutDeleted } from "../lib/strava.js";
import { HAS_COACH_FEEDBACK_SQL, getWeekStreak, getWeeklyVolume } from "../lib/weekly-volume.js";
import { detectRaceHint } from "../lib/race-results.js";
import { applyWorkoutCorrectionToView, getActiveWorkoutCorrection } from "../lib/workout-gps-fix.js";

const workoutCursorQuerySchema = z.object({
  beforeDate: z.string().datetime().optional(),
  beforeId: z.coerce.number().int().positive().optional()
});

const workoutRenameSchema = z.object({
  name: z.string().trim().min(1)
});

const workoutCommentSchema = z.object({
  body: z.string().trim().min(1).max(1000),
  channel: z.enum(["coach", "club"]).default("club")
});
const commentChannelQuery = z.object({ channel: z.enum(["coach", "club"]).default("club") });

const WORKOUTS_PAGE_SIZE = 10;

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

async function getAthleteHighlights(userId: number) {
  const [volume, streakWeeks, latestResult, weekDaysResult, nextStartResult, fitness, focusResult] = await Promise.all([
    // 12 недель — график во вкладке «Пробежки»; регулярность на главной берёт последние 6
    getWeeklyVolume([userId], 12),
    getWeekStreak(userId),
    pool.query(
      `
        select
          w.id, w.name, w.start_date,
          coalesce(wc.corrected_distance_meters, w.distance_meters) as distance_meters,
          coalesce(wc.corrected_moving_time_seconds, w.moving_time_seconds) as moving_time_seconds,
          coalesce(wc.corrected_average_speed, w.average_speed) as average_speed,
          ${averageHeartrateSql} as average_heartrate,
          coalesce(last_chat.body, nullif(btrim(w.coach_comment), '')) as coach_note,
          last_chat.author_id = w.user_id as own_reply,
          coach.full_name as coach_name,
          coach.avatar_url as coach_avatar_url,
          case when wc.corrected_streams is null then s.latlng_stream
               else wc.corrected_streams->'latlng' end as latlng_stream
        from workouts w
        join users u on u.id = w.user_id
        left join users coach on coach.id = u.coach_id
        left join lateral (
          select c.body, c.author_id from workout_comments c
          where c.workout_id = w.id and c.is_private and c.author_id in (u.coach_id, w.user_id)
          order by c.created_at desc, c.id desc limit 1
        ) last_chat on true
        left join workout_corrections wc on wc.workout_id = w.id
        left join workout_streams s on s.workout_id = w.id
        where w.user_id = $1
        order by w.start_date desc, w.id desc
        limit 1
      `,
      [userId]
    ),
    // км по дням этой недели (пн–вс) и сколько было к этому же моменту прошлой недели
    pool.query(
      `
        with days as (
          select generate_series(date_trunc('week', now()), date_trunc('week', now()) + interval '6 days', interval '1 day') as day
        )
        select d.day,
               coalesce(sum(coalesce(wc.corrected_distance_meters, w.distance_meters)), 0)::float8 as distance_meters,
               (select coalesce(sum(coalesce(wc2.corrected_distance_meters, w2.distance_meters)), 0)::float8
                  from workouts w2 left join workout_corrections wc2 on wc2.workout_id = w2.id
                 where w2.user_id = $1
                   and w2.start_date >= date_trunc('week', now()) - interval '1 week'
                   and w2.start_date < now() - interval '1 week') as last_week_to_date
        from days d
        left join workouts w on w.user_id = $1 and w.start_date >= d.day and w.start_date < d.day + interval '1 day'
        left join workout_corrections wc on wc.workout_id = w.id
        group by d.day
        order by d.day
      `,
      [userId]
    ),
    pool.query(
      `
        select id, name, race_date::text as race_date, distance_meters, goal_time_seconds,
               (race_date - current_date) as days_left
        from race_results
        where user_id = $1 and status = 'planned' and race_date >= current_date
        order by race_date, id
        limit 1
      `,
      [userId]
    ),
    getFitnessSummaries([userId]),
    pool.query(
      `
        select cn.weekly_focus, cn.weekly_focus_updated_at,
               coach.full_name as coach_name, coach.avatar_url as coach_avatar_url
          from users u
          join coach_notes cn on cn.athlete_id = u.id and cn.coach_id = u.coach_id
          left join users coach on coach.id = u.coach_id
         where u.id = $1 and nullif(btrim(cn.weekly_focus), '') is not null
         limit 1
      `,
      [userId]
    )
  ]);

  const latest = latestResult.rows[0];
  const nextStart = nextStartResult.rows[0];
  const freshness = fitness.get(userId) ?? null;
  const focusRow = focusResult.rows[0];
  const raceHint = latest
    ? await detectRaceHint({
        id: Number(latest.id),
        user_id: userId,
        name: String(latest.name ?? ""),
        distance_meters: Number(latest.distance_meters ?? 0),
        average_speed: latest.average_speed === null ? null : Number(latest.average_speed)
      })
    : null;
  return {
    weekStarts: volume.weekStarts,
    weeklyDistances: volume.byUser.get(userId) ?? [],
    streakWeeks,
    weekDays: weekDaysResult.rows.map((row) => Number(row.distance_meters)),
    lastWeekToDateMeters: Number(weekDaysResult.rows[0]?.last_week_to_date ?? 0),
    nextStart: nextStart
      ? {
          id: Number(nextStart.id),
          name: String(nextStart.name),
          race_date: String(nextStart.race_date),
          distance_meters: Number(nextStart.distance_meters),
          goal_time_seconds: nextStart.goal_time_seconds === null ? null : Number(nextStart.goal_time_seconds),
          days_left: Number(nextStart.days_left)
        }
      : null,
    // спортсмену — только упрощённая плашка свежести, без формы и усталости
    freshness: freshness ? { tsb: freshness.tsb, zone: freshness.zone } : null,
    weeklyFocus: focusRow
      ? {
          body: String(focusRow.weekly_focus),
          updated_at: focusRow.weekly_focus_updated_at
            ? new Date(focusRow.weekly_focus_updated_at).toISOString()
            : null,
          coach_name: focusRow.coach_name ?? null,
          coach_avatar_url: focusRow.coach_avatar_url ?? null
        }
      : null,
    latestWorkout: latest
      ? {
          id: Number(latest.id),
          name: latest.name,
          start_date: latest.start_date,
          distance_meters: Number(latest.distance_meters ?? 0),
          moving_time_seconds: Number(latest.moving_time_seconds ?? 0),
          average_speed: latest.average_speed === null ? null : Number(latest.average_speed),
          average_heartrate: latest.average_heartrate === null ? null : Number(latest.average_heartrate),
          route: downsampleRoute(latest.latlng_stream),
          own_reply: Boolean(latest.own_reply),
          coach_note: latest.coach_note ?? null,
          coach_name: latest.coach_note ? latest.coach_name ?? null : null,
          coach_avatar_url: latest.coach_note ? latest.coach_avatar_url ?? null : null,
          race_hint: raceHint
        }
      : null
  };
}

async function isOwnWorkout(userId: number, workoutId: number) {
  const { rowCount } = await pool.query(`select 1 from workouts where id = $1 and user_id = $2`, [workoutId, userId]);
  return Boolean(rowCount);
}

async function notifyCoachAboutComment(workoutId: number, authorId: number, body: string) {
  if (!isTelegramConfigured()) return;
  const { rows } = await pool.query(
    `
      select w.name, coalesce(wc.corrected_distance_meters, w.distance_meters) as distance_meters,
             a.full_name, c.telegram_chat_id, c.telegram_notifications_enabled
      from workouts w
      join users a on a.id = w.user_id
      join users c on c.id = a.coach_id
      left join workout_corrections wc on wc.workout_id = w.id
      where w.id = $1 and w.user_id = $2
    `,
    [workoutId, authorId]
  );
  const row = rows[0];
  if (!row?.telegram_chat_id || !row.telegram_notifications_enabled) return;
  const km = (Number(row.distance_meters) / 1000).toLocaleString("ru-RU", { maximumFractionDigits: 2 });
  const quote = body.length > 300 ? `${body.slice(0, 300)}…` : body;
  const text =
    `💬 <b>${escapeTelegramHtml(row.full_name)}</b> написал(а) к пробежке «${escapeTelegramHtml(row.name)}» · ${km} км\n` +
    `«${escapeTelegramHtml(quote)}»`;
  await sendTelegramAppLink(row.telegram_chat_id, text, `/trainer/workouts/${workoutId}`, "Открыть пробежку");
}

export async function athleteRoutes(app: FastifyInstance) {
  // Картинка 1080×1920 для сторис (кнопка «Поделиться»). Рендер тяжёлый — ограничиваем частоту
  app.get(
    "/api/athlete/workouts/:id/story.png",
    { preHandler: requireAuth, config: { rateLimit: { max: 12, timeWindow: "1 minute" } } },
    async (request, reply) => {
      requireRole(request, ["athlete"]);
      const workoutId = Number((request.params as { id: string }).id);
      if (!Number.isSafeInteger(workoutId)) {
        return reply.code(404).send({ message: "Тренировка не найдена" });
      }
      const { rows } = await pool.query(
        `select u.full_name from workouts w join users u on u.id = w.user_id where w.id = $1 and w.user_id = $2`,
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
  app.get("/api/athlete/workouts/:id/story-link", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["athlete"]);
    const workoutId = Number((request.params as { id: string }).id);
    const { rows } = await pool.query(
      `select 1 from workouts w join users u on u.id = w.user_id where w.id = $1 and w.user_id = $2`,
      [Number.isSafeInteger(workoutId) ? workoutId : 0, request.user.id]
    );
    if (!rows[0]) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }
    return { url: await signStoryLink(reply, workoutId) };
  });

  app.get(
    "/api/athlete/months/:month/story.png",
    { preHandler: requireAuth, config: { rateLimit: { max: 12, timeWindow: "1 minute" } } },
    async (request, reply) => {
      requireRole(request, ["athlete"]);
      const { month } = request.params as { month: string };
      if (!isCompletedMonth(month)) return reply.code(404).send({ message: "Месяц не найден" });
      const png = await buildMonthStoryPng(request.user.id, month);
      if (!png) return reply.code(404).send({ message: "За этот месяц нет пробежек" });
      return reply.header("Content-Type", "image/png").header("Cache-Control", "private, no-store").send(png);
    }
  );

  app.get("/api/athlete/months/:month/story-link", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["athlete"]);
    const { month } = request.params as { month: string };
    if (!isCompletedMonth(month)) return reply.code(404).send({ message: "Месяц не найден" });
    const summary = await getAthleteMonth(request.user.id, month);
    if (!summary) return reply.code(404).send({ message: "За этот месяц нет пробежек" });
    return { url: await signMonthStoryLink(reply, request.user.id, month) };
  });

  app.get(
    "/api/athlete/years/:year/story.png",
    { preHandler: requireAuth, config: { rateLimit: { max: 12, timeWindow: "1 minute" } } },
    async (request, reply) => {
      requireRole(request, ["athlete"]);
      const { year } = request.params as { year: string };
      if (year !== holidayYear(new Date())) return reply.code(404).send({ message: "Итоги года недоступны" });
      const png = await buildYearStoryPng(request.user.id, year);
      if (!png) return reply.code(404).send({ message: "За этот год нет пробежек" });
      return reply.header("Content-Type", "image/png").header("Cache-Control", "private, no-store").send(png);
    }
  );

  app.get("/api/athlete/years/:year/story-link", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["athlete"]);
    const { year } = request.params as { year: string };
    if (year !== holidayYear(new Date())) return reply.code(404).send({ message: "Итоги года недоступны" });
    if (!await getAthleteYear(request.user.id, year)) return reply.code(404).send({ message: "За этот год нет пробежек" });
    return { url: await signYearStoryLink(reply, request.user.id, year) };
  });

  app.get("/api/athlete/dashboard", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["athlete"]);
    const query = workoutCursorQuerySchema.parse(request.query);
    if (hasPartialCursor(query)) {
      return reply.code(400).send({ message: "Invalid workout cursor" });
    }
    const beforeDate = query.beforeDate ?? null;
    const beforeId = query.beforeId ?? null;
    const hasCursor = beforeDate !== null && beforeId !== null;

    const now = new Date();
    const year = holidayYear(now);
    const [profileResult, workoutsResult, statsResult, monthSummary, yearSummary] = await Promise.all([
      pool.query(
        `
          select
            u.id, u.full_name, u.username, u.avatar_url,
            ic.connected_at as connected_at,
            ic.last_synced_at as last_synced_at,
            nullif(trim(ic.last_sync_error), '') is not null as sync_failed,
            case when ic.user_id is not null then 'intervals' end as provider
          from users u
          left join intervals_connections ic on ic.user_id = u.id
          where u.id = $1
        `,
        [request.user.id]
      ),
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
                ${HAS_COACH_FEEDBACK_SQL} as has_feedback,
                exists (select 1 from race_results r where r.workout_id = w.id and r.status = 'finished') as is_race
              from workouts w
              join users u on u.id = w.user_id
              left join workout_corrections wc on wc.workout_id = w.id
              where w.user_id = $1
                and (
                  w.start_date < $2::timestamptz
                  or (w.start_date = $2::timestamptz and w.id < $3)
                )
              order by w.start_date desc, w.id desc
              limit $4
            `,
            [request.user.id, beforeDate, beforeId, WORKOUTS_PAGE_SIZE]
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
                ${HAS_COACH_FEEDBACK_SQL} as has_feedback,
                exists (select 1 from race_results r where r.workout_id = w.id and r.status = 'finished') as is_race
              from workouts w
              join users u on u.id = w.user_id
              left join workout_corrections wc on wc.workout_id = w.id
              where w.user_id = $1
              order by w.start_date desc, w.id desc
              limit $2
            `,
            [request.user.id, WORKOUTS_PAGE_SIZE]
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
        [request.user.id]
      ),
      hasCursor ? null : getAthleteMonth(request.user.id, lastCompletedMonth(now)),
      hasCursor || !year ? null : getAthleteYear(request.user.id, year)
    ]);

    const workouts = workoutsResult.rows;
    const stats = statsResult.rows[0];
    // Блок «эта неделя», серия и последняя пробежка нужны только на первой странице
    const highlights = hasCursor ? null : await getAthleteHighlights(request.user.id);
    return {
      athlete: profileResult.rows[0],
      highlights,
      yearSummary: yearSummary && {
        year: yearSummary.year,
        period: yearSummary.period,
        distanceMeters: yearSummary.distanceMeters,
        movingTimeSeconds: yearSummary.movingTimeSeconds,
        workoutCount: yearSummary.workoutCount
      },
      monthSummary: monthSummary && {
        month: monthSummary.month,
        distanceMeters: monthSummary.distanceMeters,
        movingTimeSeconds: monthSummary.movingTimeSeconds,
        workoutCount: monthSummary.workoutCount
      },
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
      nextCursor: buildNextCursor(workouts as Array<{ id: number; start_date: string }>, WORKOUTS_PAGE_SIZE)
    };
  });

  app.get("/api/athlete/trends", { preHandler: requireAuth }, async (request) => {
    requireRole(request, ["athlete"]);
    return getAthleteTrends(request.user.id);
  });

  // Лента команды: свежие пробежки своей группы (тот же тренер) + свои
  app.get("/api/athlete/feed", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["athlete"]);
    const query = workoutCursorQuerySchema.parse(request.query);
    if (hasPartialCursor(query)) {
      return reply.code(400).send({ message: "Invalid feed cursor" });
    }
    const cursor =
      query.beforeDate && query.beforeId
        ? { beforeDate: query.beforeDate, beforeId: query.beforeId }
        : null;
    const result = await getAthleteFeed(request.user.id, cursor);
    if (cursor) {
      return result;
    }
    // Топ-3 недели — только на первой странице ленты
    const { rows } = await pool.query(`select coach_id from users where id = $1`, [request.user.id]);
    const coachId = rows[0]?.coach_id as number | null;
    const leaders = coachId ? await getGroupLeaders(coachId) : [];
    return { ...result, leaders };
  });

  // Профиль одногруппника (или свой): шапка, сводка, пробежки — только чтение
  app.get("/api/athlete/athletes/:id", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["athlete"]);
    const athleteId = Number((request.params as { id: string }).id);
    const query = workoutCursorQuerySchema.parse(request.query);
    if (hasPartialCursor(query)) {
      return reply.code(400).send({ message: "Invalid workout cursor" });
    }
    if (!(await isAthleteInGroup(request.user.id, athleteId))) {
      return reply.code(404).send({ message: "Спортсмен не найден" });
    }
    const cursor =
      query.beforeDate && query.beforeId
        ? { beforeDate: query.beforeDate, beforeId: query.beforeId }
        : null;
    const overview = await getAthleteOverview(athleteId, cursor);
    if (!overview) {
      return reply.code(404).send({ message: "Спортсмен не найден" });
    }
    return overview;
  });

  app.get("/api/athlete/club", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["athlete"]);
    const { rows } = await pool.query(`select coach_id from users where id = $1`, [request.user.id]);
    const coachId = rows[0]?.coach_id;
    if (!coachId) return reply.code(404).send({ message: "Вы пока не в группе" });
    return getClub(request.user.id, Number(coachId), false);
  });

  app.get("/api/athlete/club-events", { preHandler: requireAuth }, async (request) => {
    requireRole(request, ["athlete"]);
    const { rows } = await pool.query(`select coach_id from users where id = $1`, [request.user.id]);
    if (!rows[0]?.coach_id) return { events: [] };
    return getClubEvents(request.user.id, Number(rows[0].coach_id));
  });

  app.get("/api/athlete/athletes/:id/profile", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["athlete"]);
    const athleteId = Number((request.params as { id: string }).id);
    if (!Number.isSafeInteger(athleteId) || !(await isAthleteInGroup(request.user.id, athleteId))) {
      return reply.code(404).send({ message: "Спортсмен не найден" });
    }
    const profile = await getTeammateProfile(request.user.id, athleteId);
    if (!profile) return reply.code(404).send({ message: "Спортсмен не найден" });
    return profile;
  });

  app.get("/api/athlete/athletes/:id/feed", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["athlete"]);
    const athleteId = Number((request.params as { id: string }).id);
    const query = workoutCursorQuerySchema.parse(request.query);
    if (hasPartialCursor(query)) {
      return reply.code(400).send({ message: "Invalid feed cursor" });
    }
    if (!Number.isSafeInteger(athleteId) || !(await isAthleteInGroup(request.user.id, athleteId))) {
      return reply.code(404).send({ message: "Спортсмен не найден" });
    }
    const cursor =
      query.beforeDate && query.beforeId
        ? { beforeDate: query.beforeDate, beforeId: query.beforeId }
        : null;
    return getTeammateFeed(request.user.id, athleteId, cursor);
  });

  app.get("/api/athlete/athletes/:id/trends", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["athlete"]);
    const athleteId = Number((request.params as { id: string }).id);
    if (!(await isAthleteInGroup(request.user.id, athleteId))) {
      return reply.code(404).send({ message: "Спортсмен не найден" });
    }
    return getAthleteTrends(athleteId);
  });

  // Полный недельный лидерборд группы (разворот «Посмотреть всех» под Топ-3)
  app.get("/api/athlete/leaderboard", { preHandler: requireAuth }, async (request) => {
    requireRole(request, ["athlete"]);
    const { rows } = await pool.query(`select coach_id from users where id = $1`, [request.user.id]);
    const coachId = rows[0]?.coach_id as number | null;
    return { leaderboard: coachId ? await getGroupLeaderboard(coachId) : [] };
  });

  app.post("/api/athlete/workouts/:id/like", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["athlete"]);
    const workoutId = Number((request.params as { id: string }).id);
    if (!(await isWorkoutInGroup(request.user.id, workoutId))) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }
    const inserted = await pool.query(
      `insert into workout_likes (workout_id, user_id) values ($1, $2)
       on conflict (workout_id, user_id) do nothing`,
      [workoutId, request.user.id]
    );
    return { ok: true, added: inserted.rowCount === 1, ...(await getWorkoutLikeState(workoutId, request.user.id)) };
  });

  app.delete("/api/athlete/workouts/:id/like", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["athlete"]);
    const workoutId = Number((request.params as { id: string }).id);
    if (!(await isWorkoutInGroup(request.user.id, workoutId))) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }
    await pool.query(
      `delete from workout_likes where workout_id = $1 and user_id = $2`,
      [workoutId, request.user.id]
    );
    return { ok: true, ...(await getWorkoutLikeState(workoutId, request.user.id)) };
  });

  app.get("/api/athlete/workouts/:id/likes", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["athlete"]);
    const workoutId = Number((request.params as { id: string }).id);
    if (!(await isWorkoutInGroup(request.user.id, workoutId))) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }
    return { likers: await getWorkoutLikers(workoutId) };
  });

  app.get("/api/athlete/workouts/:id/comments", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["athlete"]);
    const workoutId = Number((request.params as { id: string }).id);
    const { channel } = commentChannelQuery.parse(request.query);
    if (!(await isWorkoutInGroup(request.user.id, workoutId))) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }
    // личную переписку с тренером видит только хозяин пробежки
    if (channel === "coach" && !(await isOwnWorkout(request.user.id, workoutId))) return { comments: [] };
    return { comments: await listWorkoutComments(workoutId, request.user.id, false, channel) };
  });

  app.post("/api/athlete/workouts/:id/comments", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["athlete"]);
    const workoutId = Number((request.params as { id: string }).id);
    const body = workoutCommentSchema.parse(request.body);
    if (!(await isWorkoutInGroup(request.user.id, workoutId))) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }
    if (body.channel === "coach" && !(await isOwnWorkout(request.user.id, workoutId))) {
      return reply.code(403).send({ message: "Писать тренеру можно только под своей пробежкой" });
    }
    await addWorkoutComment(workoutId, request.user.id, body.body, body.channel);
    // спортсмен написал тренеру под своей пробежкой — сообщаем тренеру в Telegram
    if (body.channel === "coach") {
      void notifyCoachAboutComment(workoutId, request.user.id, body.body).catch((error) =>
        request.log.warn({ err: error }, "comment notification failed")
      );
    }
    return { ok: true, comments: await listWorkoutComments(workoutId, request.user.id, false, body.channel) };
  });

  app.delete("/api/athlete/comments/:id", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["athlete"]);
    const commentId = Number((request.params as { id: string }).id);
    const { rowCount } = await pool.query(
      `delete from workout_comments where id = $1 and author_id = $2`,
      [commentId, request.user.id]
    );
    if (rowCount === 0) {
      return reply.code(404).send({ message: "Комментарий не найден" });
    }
    return { ok: true };
  });

  app.get("/api/athlete/workouts/:id", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["athlete"]);
    const params = request.params as { id: string };
    const workoutId = Number(params.id);
    // Свою тренировку или тренировку одногруппника (тот же тренер) — read-only
    const workoutResult = await pool.query(
      `
        select w.*, (w.user_id = $2) as is_owner
        from workouts w
        join users a on a.id = w.user_id
        join users me on me.id = $2
        where w.id = $1
          and (
            w.user_id = $2
            or (a.role = 'athlete' and me.coach_id is not null and a.coach_id = me.coach_id)
          )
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

    // Разбор тренера — приватный: его видят только сам атлет и тренер
    if (!workoutResult.rows[0].is_owner) {
      (correctedView.workout as Record<string, unknown>).coach_comment = null;
    }

    return {
      ...correctedView,
      like: await getWorkoutLikeState(workoutId, request.user.id),
      hr_zones: (await getAthleteZones([Number(workoutResult.rows[0].user_id)])).get(Number(workoutResult.rows[0].user_id)) ?? null,
      // собеседник в переписке по пробежке — свой тренер (имя и фото в шапке чата)
      coach: workoutResult.rows[0].is_owner
        ? ((await pool.query(`select c.full_name, c.avatar_url from users me join users c on c.id = me.coach_id where me.id = $1`, [request.user.id])).rows[0] ?? null)
        : null,
      // самочувствие — личная отметка: одногруппнику не показываем
      feeling: workoutResult.rows[0].is_owner ? await getWorkoutFeeling(workoutId) : null
    };
  });

  app.put("/api/athlete/workouts/:id/feeling", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["athlete"]);
    const workoutId = Number((request.params as { id: string }).id);
    const body = workoutFeelingSchema.parse(request.body);
    const owned = await pool.query(`select 1 from workouts where id = $1 and user_id = $2`, [workoutId, request.user.id]);
    if (!owned.rows[0]) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }
    return { feeling: await saveWorkoutFeeling(workoutId, request.user.id, body) };
  });

  app.delete("/api/athlete/workouts/:id", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["athlete"]);
    const params = request.params as { id: string };
    const workoutId = Number(params.id);

    const existingWorkoutResult = await pool.query(
      `select user_id, source, source_activity_id, strava_activity_id from workouts where id = $1 and user_id = $2`,
      [workoutId, request.user.id]
    );
    const existingWorkout = existingWorkoutResult.rows[0];

    if (!existingWorkout) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }

    await markWorkoutDeleted(existingWorkout);

    const { rowCount } = await pool.query(
      `delete from workouts where id = $1 and user_id = $2`,
      [workoutId, request.user.id]
    );

    if (rowCount === 0) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }

    return { ok: true };
  });

  app.put("/api/athlete/workouts/:id/name", { preHandler: requireAuth }, async (request, reply) => {
    requireRole(request, ["athlete"]);
    const params = request.params as { id: string };
    const body = workoutRenameSchema.parse(request.body);
    const workoutId = Number(params.id);

    const result = await pool.query(
      `
        update workouts
        set name = $3,
            custom_name = $3
        where id = $1 and user_id = $2
        returning name
      `,
      [workoutId, request.user.id, body.name]
    );

    if (!result.rows[0]) {
      return reply.code(404).send({ message: "Тренировка не найдена" });
    }

    return { ok: true, name: result.rows[0].name };
  });
}
