import { FirstRun, type WatchStatus } from "../components/FirstRun";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";

import { api } from "../api";
import { sessionGeneration, useApi } from "../hooks/useApi";
import { formatDuration, formatKm, formatPace, pluralRu, clubDay } from "../lib";

// Вкладка «Пробежки»: километраж по неделям одним графиком и хронологический
// список, сгруппированный по неделям с суммой в заголовке группы.

type WorkoutRow = {
  id: number;
  name: string;
  start_date: string;
  distance_meters: number;
  moving_time_seconds: number;
  average_speed: number | null;
  has_feedback: boolean;
  is_race: boolean;
};

type RunsData = {
  athlete: WatchStatus;
  highlights: { weekStarts: string[]; weeklyDistances: number[] } | null;
  workouts: WorkoutRow[];
  nextCursor: { beforeDate: string; beforeId: number } | null;
};

const DAY_SHORT = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];
const MONTHS = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];

// Группировка по календарю клуба, независимо от часового пояса устройства.
function weekStart(date: Date) {
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  return start;
}

function weekLabel(start: Date, currentStart: Date) {
  if (start.getTime() === currentStart.getTime()) return "Эта неделя";
  const end = new Date(start);
  end.setDate(end.getDate() + 6);
  return start.getMonth() === end.getMonth()
    ? `${start.getDate()}–${end.getDate()} ${MONTHS[end.getMonth()]}`
    : `${start.getDate()} ${MONTHS[start.getMonth()]} – ${end.getDate()} ${MONTHS[end.getMonth()]}`;
}

function groupByWeek(workouts: WorkoutRow[]) {
  const groups: { start: Date; meters: number; rows: WorkoutRow[] }[] = [];
  for (const workout of workouts) {
    const start = weekStart(clubDay(workout.start_date));
    const last = groups[groups.length - 1];
    if (last && last.start.getTime() === start.getTime()) {
      last.rows.push(workout);
      last.meters += workout.distance_meters;
    } else {
      groups.push({ start, meters: workout.distance_meters, rows: [workout] });
    }
  }
  return groups;
}

function CommentIcon() {
  return (
    <svg className="runs-cm" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-label="есть комментарий тренера" role="img">
      <path d="M4 5h16v11H9l-5 4V5z" />
    </svg>
  );
}

// догруженные страницы списка живут дольше экрана: после «назад» список той же
// длины, и прокрутка встаёт на прежнее место
let savedPages: { generation: number; firstId: number | null; items: WorkoutRow[]; cursor: RunsData["nextCursor"] } | null = null;

export function AthleteRunsPage() {
  const generation = sessionGeneration();
  const rememberedExtra = savedPages?.generation === generation ? savedPages : null;
  const { data, loading, error, refresh } = useApi<RunsData>("/api/athlete/dashboard");
  const [extra, setExtra] = useState<WorkoutRow[]>(() => rememberedExtra?.items ?? []);
  const [cursor, setCursor] = useState<RunsData["nextCursor"]>(() => rememberedExtra?.cursor ?? null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const selectedStart = selected ? clubDay(selected) : null;
  const needsMore = !!cursor && (!selected || new Date(cursor.beforeDate) >= new Date(selected));
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!data) return;
    const firstId = data.workouts[0]?.id ?? null;
    if (rememberedExtra && rememberedExtra.firstId === firstId) {
      setExtra(rememberedExtra.items);
      setCursor(rememberedExtra.cursor);
    } else {
      setExtra([]);
      setCursor(data.nextCursor);
    }
  }, [data]);

  useEffect(() => {
    if (data && generation === sessionGeneration()) savedPages = { generation, firstId: data.workouts[0]?.id ?? null, items: extra, cursor };
  }, [data, extra, cursor]);

  // подгрузка при прокрутке: следующая страница, когда низ списка близко
  useEffect(() => {
    const node = sentinelRef.current;
    if (!node || !needsMore || loadingMore || moreError) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void loadMore();
      },
      { rootMargin: "600px 0px" }
    );
    observer.observe(node);
    return () => observer.disconnect();
  });

  async function loadMore() {
    if (!cursor || loadingMore) return;
    setMoreError(false);
    setLoadingMore(true);
    try {
      const search = new URLSearchParams({ beforeDate: cursor.beforeDate, beforeId: String(cursor.beforeId) });
      const more = await api<RunsData>(`/api/athlete/dashboard?${search.toString()}`);
      setExtra((prev) => [...prev, ...more.workouts]);
      setCursor(more.nextCursor);
    } catch {
      setMoreError(true);
    } finally {
      setLoadingMore(false);
    }
  }

  if (loading) {
    return (
      <div className="ds-screen">
        <div className="skeleton-block" style={{ height: 32, width: 180 }} />
        <div className="skeleton-block" style={{ height: 130, borderRadius: 16 }} />
        <div className="skeleton-block" style={{ height: 320, borderRadius: 16 }} />
      </div>
    );
  }
  if (error || !data) {
    return (
      <section className="ds-block ds-pad">
        <p className="ds-sub">{error || "Не удалось загрузить пробежки"}</p>
      </section>
    );
  }

  if (!data.workouts.length) {
    return <div className="ds-screen">
      <h1 className="ds-title">Пробежки</h1>
      <FirstRun status={data.athlete} refresh={refresh} />
    </div>;
  }

  const weeks = data.highlights?.weeklyDistances ?? [];
  const weekStarts = data.highlights?.weekStarts ?? [];
  const finished = weeks.slice(0, -1);
  const average = finished.length ? finished.reduce((sum, value) => sum + value, 0) / finished.length : 0;
  const max = Math.max(...weeks, 1);
  const workouts = [...data.workouts, ...extra];
  const groups = groupByWeek(workouts).filter(group => !selectedStart || group.start.getTime() === selectedStart.getTime());
  const selectedIndex = selected ? weekStarts.indexOf(selected) : -1;
  const currentStart = weekStart(clubDay());
  const firstWeek = weekStarts[0] ? clubDay(weekStarts[0]) : null;

  return (
    <div className="ds-screen" style={{ gap: 20 }}>
      <div>
        <h1 className="ds-title">Пробежки</h1>
        {weeks.length ? (
          <p className="ds-sub">
            В среднем {formatKm(average)} км в неделю за {finished.length} полных {pluralRu(finished.length, "неделю", "недели", "недель")}
          </p>
        ) : null}
      </div>

      {weeks.length ? (
        <section className="ds-block ds-pad" aria-label="Километраж по неделям">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
            <b style={{ fontSize: 15 }}>Километраж по неделям</b>
            <span style={{ fontSize: 13, color: "var(--ink-muted)", fontWeight: 600 }}>{weeks.length} недель</span>
          </div>
          <div className="runs-vol runs-picker" role="group" aria-label="Выбрать неделю">
            {weeks.map((meters, index) => {
              const start = weekStarts[index]!;
              const label = `${weekLabel(clubDay(start), currentStart)} · ${formatKm(meters)} км`;
              return (
                <button key={start} type="button" aria-pressed={selected === start} aria-label={label}
                  title={label} onClick={() => setSelected(selected === start ? null : start)}>
                  <i className={index === weeks.length - 1 ? "is-current" : undefined}
                    style={{ height: `${Math.max((meters / max) * 100, 4)}%` }} />
                </button>
              );
            })}
          </div>
          <div className="runs-vax">
            <span>{firstWeek ? `${firstWeek.getDate()} ${MONTHS[firstWeek.getMonth()]}` : ""}</span>
            <span>эта неделя</span>
          </div>
          {selectedStart && selectedIndex >= 0 ? (
            <div className="runs-selection">
              <strong aria-live="polite">{weekLabel(selectedStart, currentStart)} · {formatKm(weeks[selectedIndex]!)} км</strong>
              <button type="button" className="ds-link" onClick={() => setSelected(null)}>Все недели</button>
            </div>
          ) : null}
        </section>
      ) : null}

      {groups.length || needsMore ? (
        <div>
          {groups.map((group, index) => (
            <div key={group.start.toISOString()}>
              {!selected && <div className="ds-grp" style={index ? { paddingTop: 20 } : undefined}>
                <span>{weekLabel(group.start, currentStart)}</span>
                <b>{formatKm(group.meters)} км</b>
              </div>}
              <div className="ds-list">
                {group.rows.map((workout) => {
                  const date = clubDay(workout.start_date);
                  return (
                    <Link key={workout.id} className="ds-li" to={`/athlete/workouts/${workout.id}`}>
                      <div className="runs-dd">
                        <b>{date.getDate()}</b>
                        <span>{DAY_SHORT[date.getDay()]}</span>
                      </div>
                      <div className="ds-m">
                        <b>{workout.name}</b>
                        <span>
                          {formatDuration(Math.round(workout.moving_time_seconds))} · {formatPace(workout.average_speed).replace("/км", " /км")}
                          {workout.is_race ? " · старт" : ""}
                        </span>
                      </div>
                      {workout.has_feedback ? <CommentIcon /> : null}
                      <div className="ds-v">{formatKm(workout.distance_meters)}</div>
                    </Link>
                  );
                })}
              </div>
            </div>
          ))}
          {needsMore ? (
            <div ref={sentinelRef} className="runs-more" aria-live="polite">
              {moreError ? <button className="ds-link" type="button" onClick={() => void loadMore()}>Повторить загрузку</button>
                : loadingMore ? "Загружаем…" : ""}
            </div>
          ) : null}
        </div>
      ) : (
        <section className="ds-block ds-pad">
          <b style={{ fontSize: 17 }}>{selected ? "За эту неделю нет пробежек" : "Пока нет пробежек"}</b>
          {!selected ? <p className="ds-sub">Они появятся сами после синхронизации с часами.</p> : null}
        </section>
      )}
    </div>
  );
}
