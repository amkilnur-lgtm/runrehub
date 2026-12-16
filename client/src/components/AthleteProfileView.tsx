import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";

import { api } from "../api";
import { sessionGeneration, useApi } from "../hooks/useApi";
import { formatAgo, formatDuration, formatKm, formatPace } from "../lib";
import { AthleteTrends } from "./AthleteTrends";
import { ResultsPanel } from "./Results";
import { UserAvatar } from "./UserAvatar";

export type StatsPeriodKey = "week" | "month" | "year" | "allTime";

export type PeriodStats = {
  distance_meters: number;
  moving_time_seconds: number;
  elevation_gain: number;
  workout_count: number;
};

type ProfileWorkout = {
  id: number;
  name: string;
  start_date: string;
  distance_meters: number;
  moving_time_seconds: number;
  average_speed: number | null;
};

type ProfileData = {
  athlete: {
    id: number;
    full_name: string;
    username: string;
    avatar_url: string | null;
    connected_at: string | null;
    last_synced_at: string | null;
  };
  stats: Record<StatsPeriodKey, PeriodStats>;
  workouts: ProfileWorkout[];
  nextCursor: { beforeDate: string; beforeId: number } | null;
};

const PERIODS: Array<{ key: StatsPeriodKey; label: string; phrase: string }> = [
  { key: "week", label: "Неделя", phrase: "на этой неделе" },
  { key: "month", label: "Месяц", phrase: "в этом месяце" },
  { key: "year", label: "Год", phrase: "в этом году" },
  { key: "allTime", label: "Всё", phrase: "за всё время" }
];

function hoursMinutes(seconds: number) {
  return { hours: Math.floor(seconds / 3600), minutes: Math.floor((seconds % 3600) / 60) };
}

function syncLabel(connectedAt: string | null, lastSyncedAt: string | null) {
  if (!connectedAt) return { ok: false, text: "Синхронизация не подключена" };
  return { ok: true, text: lastSyncedAt ? `intervals.icu · обновлено ${formatAgo(lastSyncedAt)}` : "intervals.icu подключён" };
}

type AthleteProfileViewProps = {
  endpoint: string;
  backTo: string;
  backLabel: string;
  workoutHref: (id: number) => string;
  trends: { athleteId?: number; trendsEndpoint?: string };
  emptyHint: (connected: boolean) => string;
  // тренеру важен статус синхронизации, одногруппнику — когда человек бегал
  viewer: "trainer" | "teammate";
};

// При возврате из пробежки восстанавливаем догруженные строки только для той же сессии.
let historyPage: { generation: number; endpoint: string; first: number; extra: ProfileWorkout[]; cursor: ProfileData["nextCursor"] } | null = null;

export function AthleteProfileView({ endpoint, backTo, backLabel, workoutHref, trends, emptyHint, viewer }: AthleteProfileViewProps) {
  const { data, loading, error } = useApi<ProfileData>(endpoint);
  const [search, setSearch] = useSearchParams();
  const period = PERIODS.find(item => item.key === search.get("period"))?.key ?? "week";
  const tab = search.get("tab") === "results" ? "results" : "runs";
  function select(key: string, value: string) {
    const next = new URLSearchParams(search);
    next.set(key, value);
    setSearch(next, { replace: true, preventScrollReset: true });
  }
  const first = data?.workouts[0]?.id;
  const generation = sessionGeneration();
  const [page, setPage] = useState(() => historyPage);
  const saved = page && page.generation === generation && page.endpoint === endpoint && page.first === first ? page : null;
  const nextCursor = saved ? saved.cursor : data?.nextCursor;
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState(false);
  async function loadMore() {
    if (!nextCursor || loadingMore || !first) return;
    setLoadingMore(true);
    setLoadError(false);
    try {
      const cursor = new URLSearchParams({ beforeDate: nextCursor.beforeDate, beforeId: String(nextCursor.beforeId) });
      const more = await api<ProfileData>(`${endpoint}?${cursor}`);
      if (sessionGeneration() !== generation) return;
      historyPage = { generation, endpoint, first, extra: [...(saved?.extra ?? []), ...more.workouts], cursor: more.nextCursor };
      setPage(historyPage);
    } catch {
      setLoadError(true);
    } finally {
      setLoadingMore(false);
    }
  }

  if (loading) {
    return (
      <div className="page-stack">
        <div className="skeleton-block" style={{ height: 220 }} />
        <div className="skeleton-block" style={{ height: 380 }} />
      </div>
    );
  }

  if (error || !data) {
    return (
      <section className="panel panel-pad">
        <h2 className="panel-title">Спортсмен не найден</h2>
        <p className="muted">{error || "Возможно, он больше не в вашей группе."}</p>
        <Link to={backTo} className="back-link">
          ← {backLabel}
        </Link>
      </section>
    );
  }

  const stats = data.stats[period];
  const info = PERIODS.find((item) => item.key === period)!;
  const time = hoursMinutes(stats.moving_time_seconds);
  const sync = syncLabel(data.athlete.connected_at, data.athlete.last_synced_at);
  const workouts = [...data.workouts, ...(saved?.extra ?? [])];

  return (
    <div className="page-stack">
      <Link to={backTo} className="back-link">
        ← {backLabel}
      </Link>

      <section className="panel profile-head">
        <div className="profile-identity">
          <UserAvatar fullName={data.athlete.full_name} avatarUrl={data.athlete.avatar_url} className="avatar-lg" ariaHidden />
          <div className="profile-name">
            <h1 className="page-title">{data.athlete.full_name}</h1>
            <p className="page-subtitle profile-subtitle">
              {viewer === "trainer" ? (
                <>
                  @{data.athlete.username} · <span className={sync.ok ? "sync-ok" : "sync-off"}>{sync.text}</span>
                </>
              ) : data.workouts[0] ? (
                <>последняя пробежка {formatAgo(data.workouts[0].start_date)}</>
              ) : (
                <>@{data.athlete.username}</>
              )}
            </p>
          </div>
          <div className="segmented profile-periods" role="tablist" aria-label="Период сводки">
            {PERIODS.map((item) => (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={item.key === period}
                className={item.key === period ? "segmented-item is-active" : "segmented-item"}
                onClick={() => select("period", item.key)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
        <div className="kpi-strip kpi-strip-inner" aria-label={`Статистика ${info.phrase}`}>
          <div className="kpi">
            <div className="kpi-label">Километраж</div>
            <div className="kpi-value num">
              {formatKm(stats.distance_meters)}
              <small>км</small>
            </div>
          </div>
          <div className="kpi">
            <div className="kpi-label">Время в беге</div>
            <div className="kpi-value num">
              {time.hours}
              <small>ч</small> {time.minutes}
              <small>м</small>
            </div>
          </div>
          <div className="kpi">
            <div className="kpi-label">Набор высоты</div>
            <div className="kpi-value num">
              {Math.round(stats.elevation_gain)}
              <small>м</small>
            </div>
          </div>
          <div className="kpi">
            <div className="kpi-label">Тренировок</div>
            <div className="kpi-value num">{stats.workout_count}</div>
          </div>
        </div>
      </section>

      <div className="segmented segmented-full profile-tabs" role="tablist" aria-label="Разделы спортсмена">
        {(
          [
            ["runs", "Пробежки"],
            ["results", "Результаты"]
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            className={tab === key ? "segmented-item is-active" : "segmented-item"}
            onClick={() => select("tab", key)}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "results" ? (
        <ResultsPanel athleteId={data.athlete.id} viewer={viewer} />
      ) : (
      <>
      <AthleteTrends {...trends} volumeOnly={viewer === "teammate"} />

      <section className="panel">
        <div className="panel-head">
          <h2 className="panel-title">Вся история</h2>
          <span className="panel-hint">сначала новые</span>
        </div>
        {workouts.length === 0 ? (
          <p className="empty">{emptyHint(Boolean(data.athlete.connected_at))}</p>
        ) : (
          <ul className="run-list">
            {workouts.map((workout) => (
              <li key={workout.id}>
                <Link className="run-row run-row-profile" to={workoutHref(workout.id)}>
                  <div className="run-row-main">
                    <strong>{workout.name}</strong>
                    <span>{new Date(workout.start_date).toLocaleDateString("ru-RU", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Yekaterinburg" })} · {formatDuration(workout.moving_time_seconds)}</span>
                  </div>
                  <div className="run-metric num">
                    {formatKm(workout.distance_meters)}
                    <small>км</small>
                  </div>
                  <div className="run-metric num">
                    {formatPace(workout.average_speed).replace("/км", "")}
                    <small>/км</small>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        )}
        {nextCursor && workouts.length ? (
          <button type="button" className="panel-footer-link" disabled={loadingMore} onClick={loadMore}>
            {loadingMore ? "Загружаем…" : loadError ? "Не удалось загрузить. Повторить" : "Показать ещё"}
          </button>
        ) : null}
      </section>
      </>
      )}
    </div>
  );
}
