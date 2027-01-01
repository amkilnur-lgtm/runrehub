import { useContext, useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { api } from "../api";
import { ReviewCountContext } from "../components/AppLayout";
import { GroupHeatmap } from "../components/GroupHeatmap";
import { formatGoalTime } from "../components/Results";
import { useToast } from "../components/ToastProvider";
import { UserAvatar } from "../components/UserAvatar";
import { forgetApiCache, useApi } from "../hooks/useApi";
import { clubDay, formatAgo, formatKm, pluralRu } from "../lib";

// «Группа» тренера (client/DESIGN.md): сначала блок «Требуют внимания» и очереди —
// кому тренер нужен прямо сейчас, потом тепловая карта группы по периодам.

type DashboardAthlete = {
  id: number;
  full_name: string;
  avatar_url: string | null;
  last_workout_at: string | null;
  sync_connected?: boolean;
  last_synced_at?: string | null;
  last_sync_error?: string | null;
};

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

type DashboardData = {
  athletes: DashboardAthlete[];
  attention?: AttentionItem[];
  feedback: {
    pendingCount: number;
    olderPendingCount?: number;
    preview: Array<{
      id: number;
      name: string;
      start_date: string;
      distance_meters: number;
      athlete_name: string;
      athlete_avatar_url: string | null;
      has_reply?: boolean;
      feeling_pain?: "none" | "light" | null;
    }>;
  };
  upcomingStarts: Array<{
    id: number;
    user_id: number;
    name: string;
    race_date: string;
    distance_meters: number;
    goal_time_seconds: number | null;
    athlete_name: string;
    athlete_avatar_url: string | null;
  }>;
  stats: { week: { athlete_count: number; active_athlete_count: number; distance_meters: number } };
};

const INACTIVE_DAYS = 5;
const WEEKDAYS = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];
const MONTHS = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];

function Chevron() {
  return (
    <svg className="ds-chev" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

function RefreshIcon({ spinning }: { spinning: boolean }) {
  return (
    <svg
      className={spinning ? "is-spinning" : undefined}
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <path d="M21 3v6h-6" />
    </svg>
  );
}

function daysSince(iso: string | null) {
  if (!iso) return null;
  return Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000);
}

function raceDay(iso: string) {
  const [year, month, day] = iso.slice(0, 10).split("-").map(Number);
  const date = new Date(year!, month! - 1, day!);
  return { date, label: `${WEEKDAYS[date.getDay()]}, ${day} ${MONTHS[month! - 1]}` };
}

function syncHint(athlete: DashboardAthlete) {
  if (athlete.sync_connected === false) return "часы не подключены";
  if (athlete.last_sync_error) return "сбой синхронизации часов";
  if (athlete.last_synced_at) return `часы обн. ${formatAgo(athlete.last_synced_at)}`;
  return null;
}

export function TrainerDashboardPage() {
  const showToast = useToast();
  const { data, loading, error, refresh } = useApi<DashboardData>("/api/trainer/dashboard");
  const [syncingAthleteId, setSyncingAthleteId] = useState<number | null>(null);

  const setReviewCount = useContext(ReviewCountContext);
  useEffect(() => {
    if (data) setReviewCount(data.feedback.pendingCount);
  }, [data, setReviewCount]);

  async function handleSyncAthlete(athleteId: number, firstName: string) {
    if (syncingAthleteId !== null) return;
    setSyncingAthleteId(athleteId);
    try {
      const res = await api<{ ok: true; synced?: boolean; imported?: number }>(
        `/api/trainer/athletes/${athleteId}/sync`,
        { method: "POST" }
      );
      forgetApiCache("/api/trainer");
      refresh();
      const imported = res.imported ?? 0;
      showToast(
        "success",
        imported > 0
          ? `${firstName}: подтянуто ${imported} ${pluralRu(imported, "пробежка", "пробежки", "пробежек")}`
          : `${firstName}: часы проверены, новых пробежек нет`
      );
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : "Не удалось обновить часы");
    } finally {
      setSyncingAthleteId(null);
    }
  }

  if (loading && !data) {
    return (
      <div className="ds-screen is-wide">
        <div className="skeleton-block" style={{ height: 32, width: 180 }} />
        <div className="skeleton-block" style={{ height: 220, borderRadius: 16 }} />
        <div className="skeleton-block" style={{ height: 320, borderRadius: 16 }} />
      </div>
    );
  }
  if (error || !data) {
    return (
      <section className="ds-block ds-pad">
        <p className="ds-sub">{error || "Не удалось загрузить группу"}</p>
      </section>
    );
  }

  const attention = data.attention ?? [];
  const pending = data.feedback.preview;
  const olderPendingCount = data.feedback.olderPendingCount ?? 0;
  const inactive = data.athletes
    .map((athlete) => ({ athlete, days: daysSince(athlete.last_workout_at) }))
    .filter(({ days }) => days !== null && days >= INACTIVE_DAYS)
    .sort((a, b) => (b.days ?? 9999) - (a.days ?? 9999));
  const noRuns = data.athletes.filter((athlete) => !athlete.last_workout_at);
  const weekEnd = clubDay();
  weekEnd.setDate(weekEnd.getDate() + 7);
  const startsSoon = data.upcomingStarts.filter((start) => raceDay(start.race_date).date < weekEnd);
  const week = data.stats.week;

  return (
    <div className="ds-screen is-wide group-screen">
      <div>
        <h1 className="ds-title">Группа</h1>
        <p className="ds-sub">
          Бегали на этой неделе {week.active_athlete_count} из {week.athlete_count}
          {week.distance_meters > 0 ? ` · ${formatKm(week.distance_meters)} км` : ""}
        </p>
      </div>

      <div className="group-layout">
        <div className="group-queues">
          {attention.length ? (
            <div>
              <div className="ds-grp">
                <span>
                  Требуют внимания · <b className="group-count-warn">{attention.length}</b>
                </span>
                <span>за 7 дней</span>
              </div>
              <div className="ds-list">
                {attention.map((item) => {
                  const firstName = item.athlete_name.split(" ")[0] ?? item.athlete_name;
                  const targetHref = item.workout_id
                    ? `/trainer/workouts/${item.workout_id}`
                    : `/trainer/athletes/${item.athlete_id}${item.kind === "pain" || item.kind === "hard" ? "?feelings=1" : ""}`;
                  const pillClass = item.tone === "danger" ? "ds-pill-danger" : "ds-pill-warn";
                  if (item.can_sync) {
                    const busy = syncingAthleteId === item.athlete_id;
                    return (
                      <div key={item.key} className="ds-li group-attn-row">
                        <Link className="group-attn-main" to={targetHref}>
                          <UserAvatar fullName={item.athlete_name} avatarUrl={item.athlete_avatar_url} className="avatar-sm" />
                          <div className="ds-m">
                            <b>{firstName}</b>
                            <span>{item.subtitle}</span>
                          </div>
                        </Link>
                        <button
                          type="button"
                          className="ds-btn ds-btn-2 ds-btn-sm"
                          disabled={syncingAthleteId !== null}
                          onClick={() => void handleSyncAthlete(item.athlete_id, firstName)}
                        >
                          {busy ? "Синк…" : "Обновить"}
                        </button>
                      </div>
                    );
                  }
                  return (
                    <Link key={item.key} className="ds-li" to={targetHref}>
                      <UserAvatar fullName={item.athlete_name} avatarUrl={item.athlete_avatar_url} className="avatar-sm" />
                      <div className="ds-m">
                        <b>{firstName}</b>
                        <span>{item.subtitle}</span>
                      </div>
                      <span className={`ds-pill ${pillClass}`}>{item.badge}</span>
                      <Chevron />
                    </Link>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div>
            <div className="ds-grp">
              <span>
                На разбор за 3 дня · <b className="group-count">{data.feedback.pendingCount}</b>
              </span>
              {pending.length ? (
                <Link className="ds-link" style={{ fontSize: 14 }} to="/trainer/review">
                  Все
                </Link>
              ) : null}
            </div>
            {pending.length ? (
              <>
                <div className="ds-list">
                  {pending.map((workout) => (
                    <Link key={workout.id} className="ds-li" to={`/trainer/review?workout=${workout.id}`}>
                      <UserAvatar fullName={workout.athlete_name} avatarUrl={workout.athlete_avatar_url} className="avatar-sm" />
                      <div className="ds-m">
                        <b>{workout.athlete_name.split(" ")[0]}</b>
                        <span>
                          {workout.name} · {formatKm(workout.distance_meters)} км · {formatAgo(workout.start_date)}
                        </span>
                      </div>
                      {workout.has_reply ? (
                        <span className="ds-pill ds-pill-accent">ответ</span>
                      ) : workout.feeling_pain === "light" ? (
                        <span className="ds-pill ds-pill-warn">боль</span>
                      ) : null}
                      <Chevron />
                    </Link>
                  ))}
                </div>
                <Link className="ds-btn ds-btn-1 ds-btn-full" style={{ marginTop: 12 }} to="/trainer/review">
                  Разобрать по очереди
                </Link>
              </>
            ) : (
              <div className="ds-list">
                <div className="ds-li">
                  <div className="ds-m">
                    <span>За последние 3 дня нет пробежек на разбор</span>
                  </div>
                </div>
              </div>
            )}
            {olderPendingCount > 0 ? (
              <Link className="group-older-link" to="/trainer/review?older=1">
                Ещё {olderPendingCount} без отзыва за 4–10 дней ›
              </Link>
            ) : null}
          </div>

          {inactive.length ? (
            <div>
              <div className="ds-grp">
                <span>Не бегали {INACTIVE_DAYS}+ дней</span>
              </div>
              <div className="ds-list">
                {inactive.map(({ athlete, days }) => {
                  const firstName = athlete.full_name.split(" ")[0] ?? athlete.full_name;
                  const hint = syncHint(athlete);
                  const busy = syncingAthleteId === athlete.id;
                  return (
                    <div key={athlete.id} className="ds-li group-attn-row">
                      <Link className="group-attn-main" to={`/trainer/athletes/${athlete.id}`}>
                        <UserAvatar fullName={athlete.full_name} avatarUrl={athlete.avatar_url} className="avatar-sm" />
                        <div className="ds-m">
                          <b>{firstName}</b>
                          <span>
                            {days !== null ? `последняя — ${days} ${pluralRu(days, "день", "дня", "дней")} назад` : ""}
                            {hint ? ` · ${hint}` : ""}
                          </span>
                        </div>
                      </Link>
                      {athlete.sync_connected ? (
                        <button
                          type="button"
                          className="ds-icon-btn group-sync-icon"
                          disabled={syncingAthleteId !== null}
                          aria-label={`Обновить данные с часов (${firstName})`}
                          title="Обновить с часов"
                          onClick={() => void handleSyncAthlete(athlete.id, firstName)}
                        >
                          <RefreshIcon spinning={busy} />
                        </button>
                      ) : (
                        <Link to={`/trainer/athletes/${athlete.id}`} aria-label={`Открыть ${athlete.full_name}`}>
                          <Chevron />
                        </Link>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          {noRuns.length ? (
            <div>
              <div className="ds-grp"><span>Пока нет пробежек</span></div>
              <div className="ds-list">
                {noRuns.map((athlete) => {
                  const hint = syncHint(athlete);
                  return (
                    <Link key={athlete.id} className="ds-li" to={`/trainer/athletes/${athlete.id}`}>
                      <UserAvatar fullName={athlete.full_name} avatarUrl={athlete.avatar_url} className="avatar-sm" />
                      <div className="ds-m">
                        <b>{athlete.full_name}</b>
                        {hint ? <span>{hint}</span> : null}
                      </div>
                      <Chevron />
                    </Link>
                  );
                })}
              </div>
            </div>
          ) : null}

          {startsSoon.length ? (
            <div>
              <div className="ds-grp">
                <span>Старты в ближайшие 7 дней</span>
              </div>
              <div className="ds-list">
                {startsSoon.map((start) => (
                  <Link key={start.id} className="ds-li" to={`/trainer/athletes/${start.user_id}`}>
                    <UserAvatar fullName={start.athlete_name} avatarUrl={start.athlete_avatar_url} className="avatar-sm" />
                    <div className="ds-m">
                      <b>{start.athlete_name.split(" ")[0]}</b>
                      <span>
                        {start.name} · {formatKm(start.distance_meters, start.distance_meters % 1000 ? 1 : 0)} км · {raceDay(start.race_date).label}
                      </span>
                    </div>
                    {start.goal_time_seconds ? <span className="ds-pill ds-pill-soft">цель {formatGoalTime(start.goal_time_seconds)}</span> : null}
                  </Link>
                ))}
              </div>
            </div>
          ) : null}
        </div>

        <div className="group-main">
          <GroupHeatmap />
        </div>
      </div>
    </div>
  );
}
