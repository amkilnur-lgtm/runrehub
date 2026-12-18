import { pool } from "./db.js";
import { renderYearStoryCard } from "./report-cards.js";

const dayLabel = new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", day: "numeric", month: "long" });

type Month = {
  month: number;
  first_day: string;
  last_day: string;
  meters: number;
  seconds: number;
  workouts: number;
};

export async function getAthleteYear(userId: number, year: string) {
  const { rows } = await pool.query<Month>(
    `select extract(month from w.start_date at time zone $3)::int as month,
            to_char(min(w.start_date) at time zone $3, 'YYYY-MM-DD') as first_day,
            to_char(max(w.start_date) at time zone $3, 'YYYY-MM-DD') as last_day,
            sum(coalesce(wc.corrected_distance_meters, w.distance_meters, 0))::float8 as meters,
            sum(coalesce(wc.corrected_moving_time_seconds, w.moving_time_seconds, 0))::float8 as seconds,
            count(*)::int as workouts
       from workouts w
       left join workout_corrections wc on wc.workout_id = w.id
      where w.user_id = $1
        and w.start_date >= ($2::date::timestamp at time zone $3)
        and w.start_date < (($2::date + interval '1 year') at time zone $3)
        and w.start_date <= now()
      group by 1 order by 1`,
    [userId, year + "-01-01", "Asia/Yekaterinburg"]
  );
  if (!rows.length) return null;

  const monthlyMeters = Array<number>(12).fill(0);
  let movingTimeSeconds = 0;
  let workoutCount = 0;
  for (const row of rows) {
    monthlyMeters[row.month - 1] = row.meters;
    movingTimeSeconds += row.seconds;
    workoutCount += row.workouts;
  }
  // Наличие хотя бы одной пробежки в месяце не гарантирует полноту архива.
  const first = dayLabel.format(new Date(rows[0].first_day));
  const last = dayLabel.format(new Date(rows[rows.length - 1].last_day));
  const period = first === last ? first : `${first} – ${last}`;
  const distanceMeters = monthlyMeters.reduce((sum, value) => sum + value, 0);
  return { year, period, distanceMeters, monthlyMeters, movingTimeSeconds, workoutCount };
}

export async function buildYearStoryPng(userId: number, year: string) {
  const [summary, user] = await Promise.all([
    getAthleteYear(userId, year),
    pool.query<{ full_name: string }>("select full_name from users where id = $1 and role = 'athlete'", [userId])
  ]);
  if (!summary || !user.rows[0]) return null;
  return renderYearStoryCard({
    ...summary,
    title: `В RunRehab · ${summary.period}`,
    dateLabel: `Итоги ${year}`,
    athleteName: user.rows[0].full_name
  });
}
