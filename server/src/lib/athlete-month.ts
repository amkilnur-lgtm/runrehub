import { pool } from "./db.js";
import { renderMonthStoryCard } from "./report-cards.js";

const TIME_ZONE = "Asia/Yekaterinburg";
const monthFormat = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit" });
const dayLabel = new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", day: "numeric", month: "long" });

export function lastCompletedMonth(now = new Date()) {
  const [year, month] = monthFormat.format(now).split("-").map(Number);
  return new Date(Date.UTC(year!, month! - 2, 1)).toISOString().slice(0, 7);
}

export function isCompletedMonth(value: unknown): value is string {
  return typeof value === "string" && /^[1-9]\d{3}-(?:0[1-9]|1[0-2])$/.test(value) &&
    value <= lastCompletedMonth();
}

function daysInMonth(month: string) {
  const [year, monthNumber] = month.split("-").map(Number);
  return new Date(Date.UTC(year!, monthNumber!, 0)).getUTCDate();
}

type MonthDay = { day: number; meters: number; seconds: number; workouts: number };

export function summarizeAthleteMonth(month: string, days: MonthDay[]) {
  const byDay = new Map(days.map(row => [row.day, row]));
  let distanceMeters = 0;
  let movingTimeSeconds = 0;
  let workoutCount = 0;
  const cumulativeMeters = Array.from({ length: daysInMonth(month) }, (_, index) => {
    const row = byDay.get(index + 1);
    if (row) {
      distanceMeters += row.meters;
      movingTimeSeconds += row.seconds;
      workoutCount += row.workouts;
    }
    return distanceMeters;
  });
  return workoutCount ? { month, distanceMeters, movingTimeSeconds, workoutCount, cumulativeMeters } : null;
}

export async function getAthleteMonth(userId: number, month: string) {
  const firstDay = month + "-01";
  const { rows } = await pool.query<MonthDay>(
    `select extract(day from w.start_date at time zone $3)::int as day,
            coalesce(sum(coalesce(wc.corrected_distance_meters, w.distance_meters)), 0)::float8 as meters,
            coalesce(sum(coalesce(wc.corrected_moving_time_seconds, w.moving_time_seconds)), 0)::float8 as seconds,
            count(*)::int as workouts
       from workouts w
       left join workout_corrections wc on wc.workout_id = w.id
      where w.user_id = $1
        and w.start_date >= ($2::date::timestamp at time zone $3)
        and w.start_date < (($2::date + interval '1 month') at time zone $3)
      group by 1`,
    [userId, firstDay, TIME_ZONE]
  );
  return summarizeAthleteMonth(month, rows);
}

export async function buildMonthStoryPng(userId: number, month: string) {
  const [summary, user] = await Promise.all([
    getAthleteMonth(userId, month),
    pool.query<{ full_name: string }>("select full_name from users where id = $1 and role = 'athlete'", [userId])
  ]);
  if (!summary || !user.rows[0]) return null;

  const firstDate = dayLabel.format(new Date(month + "-01T00:00:00Z"));
  const lastDate = dayLabel.format(new Date(`${month}-${summary.cumulativeMeters.length}T00:00:00Z`));
  const monthName = firstDate.slice(firstDate.indexOf(" ") + 1);
  const displayMonth = new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", month: "long" })
    .format(new Date(month + "-01T00:00:00Z"));
  return renderMonthStoryCard({
    ...summary,
    title: `Итоги ${monthName}`,
    dateLabel: `${displayMonth[0]!.toUpperCase()}${displayMonth.slice(1)} ${month.slice(0, 4)}`,
    athleteName: user.rows[0].full_name,
    firstDate,
    lastDate
  });
}
