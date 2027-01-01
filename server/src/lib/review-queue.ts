import { pool } from "./db.js";
import { REVIEW_DONE_SQL } from "./weekly-volume.js";

const clubDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Yekaterinburg" });

// Дата начала пробежки определяет попадание в очередь даже для свежего ответа (3 клубных дня).
export function reviewStartDate(now: Date) {
  const day = new Date(clubDate.format(now) + "T00:00:00Z");
  day.setUTCDate(day.getUTCDate() - 2);
  return day.toISOString().slice(0, 10);
}

// Страховочное окно (4–10 дней назад по Екатеринбургу), чтобы пробежки после выходных не исчезали бесследно.
export function olderReviewStartDate(now: Date, totalClubDays = 10) {
  const day = new Date(clubDate.format(now) + "T00:00:00Z");
  day.setUTCDate(day.getUTCDate() - Math.max(3, totalClubDays - 1));
  return day.toISOString().slice(0, 10);
}

export type ReviewRow = {
  id: number;
  athlete_id: number;
  name: string;
  start_date: Date;
  distance_meters: number;
  athlete_name: string;
  athlete_avatar_url: string | null;
  reply_body: string | null;
  previous_message: string | null;
  reply_at: Date | null;
  feeling_effort: "easy" | "normal" | "hard" | null;
  feeling_pain: "none" | "light" | null;
  coach_note: string | null;
  weekly_focus: string | null;
};

const REVIEW_SELECT_SQL = `
  select w.id,
         w.user_id as athlete_id,
         w.name,
         w.start_date,
         coalesce(wc.corrected_distance_meters, w.distance_meters) as distance_meters,
         u.full_name as athlete_name,
         u.avatar_url as athlete_avatar_url,
         reply.body as reply_body,
         reply.created_at as reply_at,
         case when reply.author_id is not null then (
           select c.body from workout_comments c
            where c.workout_id = w.id and c.is_private and c.author_id = $1
            order by c.created_at desc, c.id desc limit 1
         ) end as previous_message,
         f.effort as feeling_effort,
         f.pain as feeling_pain,
         nullif(btrim(cn.body), '') as coach_note,
         nullif(btrim(cn.weekly_focus), '') as weekly_focus
    from workouts w
    join users u on u.id = w.user_id
    left join workout_corrections wc on wc.workout_id = w.id
    left join workout_feelings f on f.workout_id = w.id
    left join coach_notes cn on cn.athlete_id = u.id and cn.coach_id = $1
    left join lateral (
      select c.author_id, c.created_at, c.body from workout_comments c
       where c.workout_id = w.id and c.is_private
       order by c.created_at desc, c.id desc limit 1
    ) reply on reply.author_id = w.user_id
       and not exists (select 1 from review_skips rs where rs.workout_id = w.id
                        and rs.coach_id = $1 and rs.skipped_at >= reply.created_at)
`;

// У списка на главной, счётчика и разбора один состав и порядок.
export async function getReviewQueue(coachId: number, now = new Date()) {
  const { rows } = await pool.query<ReviewRow>(
    `${REVIEW_SELECT_SQL}
      where u.role = 'athlete' and u.coach_id = $1
        and w.start_date >= ($2::date::timestamp at time zone 'Asia/Yekaterinburg')
        and w.start_date <= $3::timestamptz
        and (reply.author_id is not null or not ${REVIEW_DONE_SQL})
      order by reply.created_at asc nulls last,
               (f.pain = 'light') desc nulls last,
               w.start_date, w.id`,
    [coachId, reviewStartDate(now), now]
  );
  return rows;
}

export async function getOlderUnreviewedWorkouts(coachId: number, now = new Date(), limit = 20) {
  const { rows } = await pool.query<ReviewRow>(
    `${REVIEW_SELECT_SQL}
      where u.role = 'athlete' and u.coach_id = $1
        and w.start_date >= ($2::date::timestamp at time zone 'Asia/Yekaterinburg')
        and w.start_date < ($3::date::timestamp at time zone 'Asia/Yekaterinburg')
        and (reply.author_id is not null or not ${REVIEW_DONE_SQL})
      order by reply.created_at asc nulls last,
               (f.pain = 'light') desc nulls last,
               w.start_date desc, w.id desc
      limit $4`,
    [coachId, olderReviewStartDate(now), reviewStartDate(now), limit]
  );
  return rows;
}
