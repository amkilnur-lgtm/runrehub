import { useEffect, useState } from "react";
import { DEFAULT_HR_ZONES, intensityPercent, zoneRangeLabels, type AthleteHrZones } from "../lib-hrzones";
import {
  Link,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router-dom";

import { api } from "../api";
import {
  formatRaceTime,
  formatTimeDigits,
  parseRaceTime,
  ResultsPanel,
} from "../components/Results";
import { useToast } from "../components/ToastProvider";
import { CoachHealthBlock } from "../components/CoachHealthBlock";
import { BirthdayDialog } from "../components/BirthdayDialog";
import { UserAvatar } from "../components/UserAvatar";
import { forgetApiCache, useApi } from "../hooks/useApi";
import {
  clubDay,
  formatAgo,
  formatDuration,
  formatKm,
  formatPace,
  pluralRu,
} from "../lib";
import { isTelegramMiniApp } from "../telegram";

// Карточка спортсмена у тренера (client/DESIGN.md):
// шапка с быстрым переключателем учеников и статусом часов → задание на неделю и заметка тренера →
// 3 вкладки («Обзор» · «Пробежки» · «Старты и здоровье»).

type CycleLevel = "week" | "blocks" | "season";
type AthleteTab = "overview" | "runs" | "starts";

type Totals = {
  distance_meters: number;
  elevation_gain: number;
  moving_time_seconds: number;
  workout_count: number;
};
type Threshold = {
  pace_seconds_per_km: number;
  source: "manual" | "race";
  race?: {
    name: string;
    race_date: string;
    distance_meters: number;
    official_time_seconds: number;
  };
} | null;
type Cycles = {
  level: CycleLevel;
  bars: { start: string; distance_meters: number }[];
  totals: Totals;
  previous: Totals;
  zone_seconds: number[];
  hr_zones: AthleteHrZones | null;
  threshold: Threshold;
  pace_zone_bounds: number[] | null;
  pace_zone_seconds: number[] | null;
};
type State = {
  fitness: {
    ctl: number;
    atl: number;
    tsb: number;
    ramp7: number;
    zone: "fresh" | "neutral" | "productive" | "overload";
  } | null;
  feelings: {
    hard: number;
    pain: number;
    marked: number;
    runs: Array<{ id: number; name: string; date: string; effort: string | null; pain: string | null }>;
  };
  note: string;
  weekly_focus?: string;
  weekly_focus_updated_at?: string | null;
  roster?: Array<{ id: number; full_name: string; avatar_url: string | null }>;
  next_start_days: number | null;
  fitness_series: { date: string; ctl: number; atl: number; tsb: number }[];
  birthday: { day: number; month: number; hidden: boolean } | null;
};
type WorkoutRow = {
  id: number;
  name: string;
  start_date: string;
  distance_meters: number;
  average_speed: number | null;
  average_heartrate?: number | null;
  has_feedback?: boolean;
  has_unread_reply?: boolean;
  feeling_effort?: "easy" | "normal" | "hard" | null;
  feeling_pain?: "none" | "light" | null;
  is_race?: boolean;
};
type WorkoutCursor = { beforeDate: string; beforeId: number } | null;
type Profile = {
  athlete: {
    id: number;
    full_name: string;
    avatar_url: string | null;
    provider?: "intervals" | null;
    last_synced_at?: string | null;
    last_sync_error?: string | null;
  };
  stats?: {
    allTime?: { workout_count: number };
  };
  workouts: WorkoutRow[];
  nextCursor?: WorkoutCursor;
};

const MONTHS_GEN = [
  "января",
  "февраля",
  "марта",
  "апреля",
  "мая",
  "июня",
  "июля",
  "августа",
  "сентября",
  "октября",
  "ноября",
  "декабря",
];

const LEVELS: { value: CycleLevel; label: string }[] = [
  { value: "week", label: "Неделя" },
  { value: "blocks", label: "4 недели" },
  { value: "season", label: "Сезон" },
];
const DAYS = ["пн", "вт", "ср", "чт", "пт", "сб", "вс"];
const MONTHS = [
  "янв",
  "фев",
  "мар",
  "апр",
  "мая",
  "июн",
  "июл",
  "авг",
  "сен",
  "окт",
  "ноя",
  "дек",
];
const PACE_ZONE_NAMES = [
  "Лёгкий",
  "Марафонский",
  "Пороговый",
  "Интервальный",
  "Повторный",
];

function paceText(seconds: number) {
  const rounded = Math.round(seconds);
  return `${Math.floor(rounded / 60)}:${String(rounded % 60).padStart(2, "0")}`;
}

function paceRanges(bounds: number[]) {
  return [
    `медленнее ${paceText(bounds[0]!)}`,
    `${paceText(bounds[0]!)}–${paceText(bounds[1]!)}`,
    `${paceText(bounds[1]!)}–${paceText(bounds[2]!)}`,
    `${paceText(bounds[2]!)}–${paceText(bounds[3]!)}`,
    `быстрее ${paceText(bounds[3]!)}`,
  ];
}

function workoutStatusBadge(workout: WorkoutRow) {
  if (workout.has_unread_reply) {
    return { cls: "ds-pill-accent", text: "💬 Ответ" };
  }
  if (workout.feeling_pain === "light") {
    return { cls: "ds-pill-danger", text: "⚠ Боль" };
  }
  if (workout.feeling_effort === "hard" && !workout.has_feedback) {
    return { cls: "ds-pill-warn", text: "Тяжело" };
  }
  if (workout.has_feedback) {
    return { cls: "ds-pill-good", text: "✓ Разобрано" };
  }
  return { cls: "ds-pill-soft", text: "Без отзыва" };
}

function HrZonesLine({ athleteId, zones, onSaved }: { athleteId: number; zones: AthleteHrZones; onSaved: () => void }) {
  const showToast = useToast();
  const [editing, setEditing] = useState(false);
  const [maxHr, setMaxHr] = useState("");
  const [lthr, setLthr] = useState("");
  const [saving, setSaving] = useState(false);

  async function save(values: { max_hr: number | null; lthr: number | null }) {
    setSaving(true);
    try {
      await api(`/api/trainer/athletes/${athleteId}/hr-zones`, { method: "PUT", body: JSON.stringify(values) });
      forgetApiCache(`/api/trainer/athletes/${athleteId}`);
      forgetApiCache("/api/trainer/group-heatmap");
      setEditing(false);
      onSaved();
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : "Не удалось сохранить");
    } finally {
      setSaving(false);
    }
  }

  if (editing) {
    const max = maxHr ? Number(maxHr) : null;
    const thr = lthr ? Number(lthr) : null;
    const valid =
      (max !== null || thr !== null) &&
      (max === null || (max >= 140 && max <= 230)) &&
      (thr === null || (thr >= 120 && thr <= 215)) &&
      !(max && thr && thr >= max);
    return (
      <div className="cy-thr-edit">
        <div className="hrz-edit">
          <label>
            Макс. пульс
            <input inputMode="numeric" value={maxHr} placeholder="190" autoFocus onChange={(e) => setMaxHr(e.target.value.replace(/\D/g, "").slice(0, 3))} />
          </label>
          <label>
            Порог, если знаете
            <input inputMode="numeric" value={lthr} placeholder={max ? String(Math.round(max * 0.91)) : "172"} onChange={(e) => setLthr(e.target.value.replace(/\D/g, "").slice(0, 3))} />
          </label>
        </div>
        <div className="workout-coach-actions">
          <button type="button" className="ds-btn ds-btn-1 ds-btn-sm" disabled={saving || !valid} onClick={() => void save({ max_hr: max, lthr: thr })}>
            Сохранить
          </button>
          {zones.source === "coach" ? (
            <button type="button" className="ds-btn ds-btn-3" disabled={saving} onClick={() => void save({ max_hr: null, lthr: null })}>
              Считать автоматически
            </button>
          ) : null}
          <button type="button" className="ds-btn ds-btn-3" onClick={() => setEditing(false)}>
            Отмена
          </button>
        </div>
      </div>
    );
  }
  return (
    <p className="ds-zsrc">
      <button
        type="button"
        className="cy-link"
        onClick={() => {
          setMaxHr(zones.source === "coach" && zones.max_hr ? String(zones.max_hr) : "");
          setLthr(zones.source === "coach" ? String(zones.lthr) : "");
          setEditing(true);
        }}
      >
        {zones.source === "coach" ? `Пульс по тесту: макс. ${zones.max_hr ?? "—"} · порог ${zones.lthr} — изменить` : "Указать пульс по тесту"}
      </button>
    </p>
  );
}

function ThresholdLine({
  athleteId,
  threshold,
  onSaved,
}: {
  athleteId: number;
  threshold: Threshold;
  onSaved: () => void;
}) {
  const showToast = useToast();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);

  async function save(pace: number | null) {
    setSaving(true);
    try {
      await api(`/api/trainer/athletes/${athleteId}/threshold`, {
        method: "PUT",
        body: JSON.stringify({ pace }),
      });
      forgetApiCache(`/api/trainer/athletes/${athleteId}`);
      setEditing(false);
      onSaved();
    } catch (err) {
      showToast(
        "error",
        err instanceof Error ? err.message : "Не удалось сохранить",
      );
    } finally {
      setSaving(false);
    }
  }

  if (editing) {
    const seconds = parseRaceTime(value);
    return (
      <div className="cy-thr-edit">
        <label>
          Пороговый темп, мин:сек на км
          <input
            inputMode="numeric"
            value={value}
            placeholder="4:01"
            autoFocus
            onChange={(event) => setValue(formatTimeDigits(event.target.value))}
          />
        </label>
        <div className="workout-coach-actions">
          <button
            type="button"
            className="ds-btn ds-btn-1 ds-btn-sm"
            disabled={saving || !seconds}
            onClick={() => void save(seconds)}
          >
            Сохранить
          </button>
          {threshold?.source === "manual" ? (
            <button
              type="button"
              className="ds-btn ds-btn-3"
              disabled={saving}
              onClick={() => void save(null)}
            >
              Считать по старту
            </button>
          ) : null}
          <button
            type="button"
            className="ds-btn ds-btn-3"
            onClick={() => setEditing(false)}
          >
            Отмена
          </button>
        </div>
      </div>
    );
  }

  const open = () => {
    setValue(threshold ? paceText(threshold.pace_seconds_per_km) : "");
    setEditing(true);
  };
  if (!threshold) {
    return (
      <p className="ds-sub cy-thr">
        Для зон темпа нужен пороговый темп — с часов или по тесту.{" "}
        <button type="button" className="cy-link" onClick={open}>
          Указать
        </button>
      </p>
    );
  }
  return (
    <p className="ds-sub cy-thr">
      Порог {paceText(threshold.pace_seconds_per_km)} /км —{" "}
      {threshold.source === "manual"
        ? "указан тренером"
        : `оценка по старту ${threshold.race ? `«${threshold.race.name}» за ${formatRaceTime(threshold.race.official_time_seconds)}` : ""}`}
      .{" "}
      <button type="button" className="cy-link" onClick={open}>
        {threshold.source === "manual" ? "Изменить" : "Указать точно"}
      </button>
    </p>
  );
}

const FRESH = {
  fresh: {
    text: "свежий — можно нагружаться и стартовать",
    tone: "var(--good-ink)",
  },
  neutral: { text: "обычный режим", tone: "var(--ink-muted)" },
  productive: {
    text: "продуктивная нагрузка, идёт рост формы",
    tone: "var(--ink-2)",
  },
  overload: {
    text: "перегруз — стоит разгрузиться",
    tone: "var(--danger-ink)",
  },
} as const;

function signed(value: number, digits = 0) {
  const text = Math.abs(value).toLocaleString("ru-RU", {
    maximumFractionDigits: digits,
    minimumFractionDigits: digits,
  });
  return `${value > 0 ? "+" : value < 0 ? "−" : ""}${text}`;
}

function hoursMinutes(seconds: number) {
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return h
    ? `${h}:${String(m).padStart(2, "0")}`
    : formatDuration(Math.round(seconds));
}

function compareSentence(level: CycleLevel, current: number, previous: number) {
  const what =
    level === "week"
      ? "к этому дню прошлой недели"
      : level === "blocks"
        ? "за 4 недели до этого"
        : "за полгода до этого";
  if (!previous && !current) return null;
  if (!previous)
    return level === "week"
      ? "Прошлая неделя к этому дню — 0 км"
      : level === "blocks"
        ? "4 недели до этого — 0 км"
        : "Полгода до этого — 0 км";
  const percent = Math.round(((current - previous) / previous) * 100);
  if (Math.abs(percent) < 3)
    return `Столько же, сколько ${what} (${formatKm(previous)} км)`;
  return `На ${Math.abs(percent)}% ${percent > 0 ? "больше" : "меньше"}, чем ${what} (${formatKm(previous)} км)`;
}

function CyclesBlock({
  athleteId,
  initialLevel,
}: {
  athleteId: number;
  initialLevel: CycleLevel;
}) {
  const [level, setLevel] = useState<CycleLevel>(initialLevel);
  const [paceOpen, setPaceOpen] = useState(false);
  const [hrOpen, setHrOpen] = useState(false);
  const { data, refresh } = useApi<Cycles>(
    `/api/trainer/athletes/${athleteId}/cycles?level=${level}`,
  );
  const cycles = data && data.level === level ? data : null;
  const today = (clubDay().getDay() + 6) % 7;
  const max = cycles
    ? Math.max(...cycles.bars.map((bar) => bar.distance_meters), 1)
    : 1;
  const zoneTotal = cycles
    ? cycles.zone_seconds.reduce((sum, value) => sum + value, 0)
    : 0;

  const title = (() => {
    if (!cycles) return "";
    const first = clubDay(cycles.bars[0]!.start);
    const lastStart = clubDay(cycles.bars[cycles.bars.length - 1]!.start);
    const end = new Date(lastStart);
    if (level !== "week") end.setDate(end.getDate() + 6);
    const range =
      first.getMonth() === end.getMonth()
        ? `${first.getDate()}–${end.getDate()} ${MONTHS[end.getMonth()]}`
        : `${first.getDate()} ${MONTHS[first.getMonth()]} – ${end.getDate()} ${MONTHS[end.getMonth()]}`;
    return level === "week"
      ? `Эта неделя · ${range}`
      : level === "blocks"
        ? `4 недели · ${range}`
        : "Сезон · 6 месяцев";
  })();

  return (
    <section className="ds-block ds-pad" aria-label="Циклы">
      <div className="cy-head">
        <b>Циклы</b>
      </div>
      <div className="ds-seg" role="group" aria-label="Период">
        {LEVELS.map((item) => (
          <button
            key={item.value}
            type="button"
            aria-pressed={level === item.value}
            onClick={() => setLevel(item.value)}
          >
            {item.label}
          </button>
        ))}
      </div>
      {!cycles ? (
        <div
          className="skeleton-block"
          style={{ height: 220, borderRadius: 12, marginTop: 14 }}
        />
      ) : (
        <>
          <div className="cy-title">
            <b>{title}</b>
            <span>
              {level === "week"
                ? "пн–вс"
                : level === "blocks"
                  ? "по неделям"
                  : "по неделям, 26 недель"}
            </span>
          </div>
          <div className="workout-stats-row cy-stats">
            <div>
              <span>км</span>
              <b>{formatKm(cycles.totals.distance_meters)}</b>
            </div>
            <div>
              <span>
                {level === "season"
                  ? "км в неделю"
                  : pluralRu(
                      cycles.totals.workout_count,
                      "пробежка",
                      "пробежки",
                      "пробежек",
                    )}
              </span>
              <b>
                {level === "season"
                  ? formatKm(cycles.totals.distance_meters / cycles.bars.length)
                  : cycles.totals.workout_count}
              </b>
            </div>
            <div>
              <span>время</span>
              <b>{hoursMinutes(cycles.totals.moving_time_seconds)}</b>
            </div>
          </div>
          {compareSentence(
            level,
            cycles.totals.distance_meters,
            cycles.previous.distance_meters,
          ) ? (
            <p className="cy-msg">
              {compareSentence(
                level,
                cycles.totals.distance_meters,
                cycles.previous.distance_meters,
              )}
            </p>
          ) : null}
          <div
            className={`cy-bars is-${level}`}
            role="img"
            aria-label={`Км: ${cycles.bars.map((bar) => formatKm(bar.distance_meters)).join(", ")}`}
          >
            {cycles.bars.map((bar, index) => {
              const future = level === "week" && index > today;
              const current =
                level === "week"
                  ? index === today
                  : index === cycles.bars.length - 1;
              const height = bar.distance_meters
                ? Math.max((bar.distance_meters / max) * 100, 6)
                : 0;
              return (
                <div key={bar.start} className="cy-col">
                  {level !== "season" && bar.distance_meters ? (
                    <span className="cy-val">
                      {formatKm(bar.distance_meters)}
                    </span>
                  ) : null}
                  <i
                    className={
                      future
                        ? "is-future"
                        : current
                          ? "is-now"
                          : bar.distance_meters
                            ? undefined
                            : "is-zero"
                    }
                    style={height ? { height: `${height}%` } : undefined}
                  />
                </div>
              );
            })}
          </div>
          <div className={`cy-axis is-${level}`} aria-hidden="true">
            {cycles.bars.map((bar, index) => {
              const start = clubDay(bar.start);
              let label = "";
              if (level === "week") label = DAYS[index]!;
              else if (level === "blocks")
                label =
                  index === cycles.bars.length - 1
                    ? "эта"
                    : `${String(start.getDate()).padStart(2, "0")}.${String(start.getMonth() + 1).padStart(2, "0")}`;
              else if (index === cycles.bars.length - 1) label = "эта";
              else if (start.getDate() <= 7) label = MONTHS[start.getMonth()]!;
              const isNow =
                level === "week"
                  ? index === today
                  : index === cycles.bars.length - 1;
              return (
                <span key={bar.start} className={isNow ? "is-now" : undefined}>
                  {label}
                </span>
              );
            })}
          </div>
          <div className="cy-zones">
            {cycles.pace_zone_seconds && cycles.pace_zone_bounds
              ? (() => {
                  const total = cycles.pace_zone_seconds.reduce(
                    (sum, value) => sum + value,
                    0,
                  );
                  const ranges = paceRanges(cycles.pace_zone_bounds);
                  const top = cycles.pace_zone_seconds
                    .map((value, index) => ({ value, index }))
                    .filter((zone) => zone.value > 0)
                    .sort((a, b) => b.value - a.value)
                    .slice(0, 2)
                    .map(
                      (zone) =>
                        `${PACE_ZONE_NAMES[zone.index]!.toLowerCase()} ${Math.round((zone.value / total) * 100)}%`,
                    )
                    .join(" · ");
                  return total > 0 ? (
                    <>
                      <button
                        type="button"
                        className="cy-toggle"
                        aria-expanded={paceOpen}
                        onClick={() => setPaceOpen((value) => !value)}
                      >
                        <b>Зоны темпа</b>
                        <span>{paceOpen ? "свернуть" : top}</span>
                        <i className="cy-chev" aria-hidden="true" />
                      </button>
                      <div
                        className="ds-zbar"
                        role="img"
                        aria-label={PACE_ZONE_NAMES.map(
                          (name, i) =>
                            `${name} ${Math.round((cycles.pace_zone_seconds![i]! / total) * 100)}%`,
                        ).join(", ")}
                      >
                        {cycles.pace_zone_seconds.map((value, index) =>
                          value > 0 ? (
                            <i
                              key={index}
                              style={{
                                flex: value,
                                background: `var(--pz-${index + 1})`,
                              }}
                            />
                          ) : null,
                        )}
                      </div>
                      {paceOpen ? (
                        <>
                          <ul className="cy-pz">
                            {PACE_ZONE_NAMES.map((name, index) => (
                              <li key={name}>
                                <i
                                  style={{
                                    background: `var(--pz-${index + 1})`,
                                  }}
                                />
                                <div>
                                  <b>{name}</b>
                                  <em>{ranges[index]}</em>
                                </div>
                                <span>
                                  {hoursMinutes(
                                    cycles.pace_zone_seconds![index]!,
                                  )}
                                </span>
                                <strong>
                                  {Math.round(
                                    (cycles.pace_zone_seconds![index]! /
                                      total) *
                                      100,
                                  )}
                                  %
                                </strong>
                              </li>
                            ))}
                          </ul>
                          <ThresholdLine
                            athleteId={athleteId}
                            threshold={cycles.threshold}
                            onSaved={refresh}
                          />
                        </>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <div className="cy-title" style={{ marginTop: 0 }}>
                        <b>Зоны темпа</b>
                      </div>
                      <p className="ds-sub">
                        Нет пробежек с записью темпа за этот период.
                      </p>
                      <ThresholdLine
                        athleteId={athleteId}
                        threshold={cycles.threshold}
                        onSaved={refresh}
                      />
                    </>
                  );
                })()
              : null}
          </div>
          {zoneTotal > 0 ? (
            <div className="cy-zones">
              <button
                type="button"
                className="cy-toggle"
                aria-expanded={hrOpen}
                onClick={() => setHrOpen((value) => !value)}
              >
                <b>Зоны пульса</b>
                <span>
                  {hrOpen ? "свернуть" : `интенсивность ${intensityPercent(cycles.zone_seconds) ?? 0}%`}
                </span>
                <i className="cy-chev" aria-hidden="true" />
              </button>
              <div className="ds-zbar">
                {cycles.zone_seconds.map((value, index) =>
                  value > 0 ? (
                    <i
                      key={index}
                      style={{
                        flex: value,
                        background: `var(--hrz-${index + 1})`,
                      }}
                    />
                  ) : null,
                )}
              </div>
              {hrOpen ? (
                <>
                  <div className="ds-zleg">
                    {cycles.zone_seconds.map((value, index) => (
                      <span key={index}>
                        <i style={{ background: `var(--hrz-${index + 1})` }} />
                        {index + 1} · {zoneRangeLabels((cycles.hr_zones ?? DEFAULT_HR_ZONES).bounds)[index]} ·{" "}
                        {Math.round((value / zoneTotal) * 100)}%
                      </span>
                    ))}
                  </div>
                  <HrZonesLine athleteId={athleteId} zones={cycles.hr_zones ?? DEFAULT_HR_ZONES} onSaved={refresh} />
                </>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

function FitnessChart({ series }: { series: State["fitness_series"] }) {
  if (series.length < 14)
    return <p className="ds-sub">Мало данных о нагрузке для графика.</p>;
  const W = 328;
  const top = 8;
  const lineH = 100;
  const tsbTop = top + lineH + 26;
  const tsbH = 40;
  const n = series.length;
  const x = (i: number) => 4 + (i * (W - 8)) / (n - 1);
  const values = series.flatMap((p) => [p.ctl, p.atl]);
  const span = Math.max(Math.max(...values) - Math.min(...values), 10);
  const lo = Math.max(0, Math.min(...values) - span * 0.12);
  const hi = Math.max(...values) + span * 0.08;
  const y = (v: number) => top + lineH - ((v - lo) / (hi - lo)) * lineH;
  const line = (key: "ctl" | "atl") =>
    series
      .map(
        (p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p[key]).toFixed(1)}`,
      )
      .join(" ");
  const tsbMax = Math.max(14, ...series.map((p) => Math.abs(p.tsb)));
  const mid = tsbTop + tsbH / 2;
  const ty = (v: number) => mid - (v / tsbMax) * (tsbH / 2);
  const last = series[n - 1]!;
  const label = (d: Date) => `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  const ticks = series
    .map((_, i) => (i % 14 === 0 ? i : -1))
    .filter((i) => i >= 0);
  const tone = (tsb: number) =>
    tsb > 5 ? "is-fresh" : tsb < -30 ? "is-over" : "";
  return (
    <svg
      className="fit-chart"
      viewBox={`0 0 ${W} ${tsbTop + tsbH + 18}`}
      role="img"
      aria-label={`Форма ${Math.round(last.ctl)}, усталость ${Math.round(last.atl)}, свежесть ${Math.round(last.tsb)} — за ${Math.round(n / 7)} недель`}
    >
      {ticks.map((i) => (
        <line
          key={i}
          x1={x(i)}
          x2={x(i)}
          y1={top}
          y2={top + lineH}
          className="fit-grid"
        />
      ))}
      <path d={line("atl")} className="fit-atl" />
      <path d={line("ctl")} className="fit-ctl" />
      <circle cx={x(n - 1)} cy={y(last.ctl)} r={4} className="fit-dot-ctl" />
      <circle cx={x(n - 1)} cy={y(last.atl)} r={4} className="fit-dot-atl" />
      <text x={4} y={tsbTop - 6} className="fit-cap">
        свежесть по дням
      </text>
      <line x1={4} x2={W - 4} y1={mid} y2={mid} className="fit-grid" />
      {series.map((p, i) => {
        const h = Math.max(1, Math.abs(ty(p.tsb) - mid));
        return (
          <rect
            key={p.date}
            x={x(i) - 1.3}
            width={2.6}
            y={p.tsb >= 0 ? mid - h : mid}
            height={h}
            rx={1}
            className={`fit-tsb ${tone(p.tsb)}`}
          />
        );
      })}
      <text x={4} y={tsbTop + tsbH + 15} className="fit-cap">
        {label(clubDay(series[0]!.date))}
      </text>
      <text
        x={W / 2}
        y={tsbTop + tsbH + 15}
        className="fit-cap"
        textAnchor="middle"
      >
        {label(clubDay(series[Math.floor(n / 2)]!.date))}
      </text>
      <text
        x={W - 4}
        y={tsbTop + tsbH + 15}
        className="fit-cap"
        textAnchor="end"
      >
        сегодня
      </text>
    </svg>
  );
}

function fitnessConclusion(
  series: State["fitness_series"],
  zone: keyof typeof FRESH,
) {
  if (series.length < 22) return null;
  const now = series[series.length - 1]!.ctl;
  const before = series[series.length - 22]!.ctl;
  const delta = now - before;
  const trend =
    Math.abs(delta) < Math.max(1.5, before * 0.05)
      ? "Форма почти не меняется 3 недели"
      : delta > 0
        ? `Форма растёт 3 недели: ${Math.round(before)} → ${Math.round(now)}`
        : `Форма снижается 3 недели: ${Math.round(before)} → ${Math.round(now)}`;
  return { trend: `${trend}.`, fresh: `Свежесть: ${FRESH[zone].text}.` };
}

function CoachBriefField({
  title,
  visibility,
  placeholder,
  emptyHint,
  addLabel,
  endpoint,
  initial,
  responseKey,
}: {
  title: string;
  visibility: string;
  placeholder: string;
  emptyHint: string;
  addLabel: string;
  endpoint: string;
  initial: string;
  responseKey: "note" | "weekly_focus";
}) {
  const showToast = useToast();
  const [text, setText] = useState(initial);
  const [draft, setDraft] = useState(initial);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setText(initial);
    setDraft(initial);
    setEditing(false);
  }, [initial, endpoint]);

  async function save() {
    setSaving(true);
    try {
      const res = await api<Record<string, string>>(endpoint, {
        method: "PUT",
        body: JSON.stringify({ body: draft }),
      });
      const next = res[responseKey] ?? draft.trim();
      setText(next);
      setDraft(next);
      setEditing(false);
      forgetApiCache("/api/trainer");
    } catch (err) {
      showToast(
        "error",
        err instanceof Error ? err.message : "Не удалось сохранить",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="ds-block ds-pad coach-brief-card" aria-label={title}>
      <div className="coach-brief-head">
        <b>{title}</b>
        <span>{visibility}</span>
      </div>
      {editing ? (
        <div className="workout-coach-edit" style={{ marginTop: 4 }}>
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            rows={3}
            placeholder={placeholder}
            autoFocus
          />
          <div className="workout-coach-actions">
            <button
              type="button"
              className="ds-btn ds-btn-1 ds-btn-sm"
              disabled={saving}
              onClick={() => void save()}
            >
              {saving ? "Сохраняем…" : "Сохранить"}
            </button>
            <button
              type="button"
              className="ds-btn ds-btn-3"
              onClick={() => {
                setDraft(text);
                setEditing(false);
              }}
            >
              Отмена
            </button>
          </div>
        </div>
      ) : (
        <>
          {text ? (
            <p className="coach-brief-body">{text}</p>
          ) : (
            <p className="coach-brief-empty">{emptyHint}</p>
          )}
          <div>
            <button
              type="button"
              className="ds-btn ds-btn-3"
              style={{ height: 38, padding: 0 }}
              onClick={() => setEditing(true)}
            >
              {text ? "Изменить" : addLabel}
            </button>
          </div>
        </>
      )}
    </section>
  );
}

export function TrainerAthletePage() {
  const showToast = useToast();
  const params = useParams();
  const navigate = useNavigate();
  const athleteId = Number(params.id);
  const [search, setSearch] = useSearchParams();
  const showFeelings = search.get("feelings") === "1";
  const cycleParam = search.get("cycle");
  const initialCycle: CycleLevel =
    cycleParam === "blocks" || cycleParam === "season" ? cycleParam : "week";
  const tabParam = search.get("tab");
  const activeTab: AthleteTab =
    tabParam === "runs" || tabParam === "starts" ? tabParam : "overview";

  const { data: profile, error, refresh: refreshProfile } = useApi<Profile>(
    `/api/trainer/athletes/${athleteId}`,
  );
  const { data: state, refresh: refreshState } = useApi<State>(
    `/api/trainer/athletes/${athleteId}/state`,
  );

  const [fitOpen, setFitOpen] = useState<"tsb" | "ctl" | null>(null);
  const [birthdayOpen, setBirthdayOpen] = useState(false);
  const [syncing, setSyncing] = useState(false);

  // Дополнительные страницы пробежек во вкладке «Пробежки»
  const [extraWorkouts, setExtraWorkouts] = useState<WorkoutRow[]>([]);
  const [cursor, setCursor] = useState<WorkoutCursor | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    setExtraWorkouts([]);
    setCursor(undefined);
    setFitOpen(null);
  }, [athleteId]);

  function selectTab(nextTab: AthleteTab) {
    const next = new URLSearchParams(search);
    if (nextTab === "overview") next.delete("tab");
    else next.set("tab", nextTab);
    setSearch(next, { replace: true, preventScrollReset: true });
  }

  async function handleSyncWatch() {
    if (syncing) return;
    setSyncing(true);
    try {
      const res = await api<{ ok: true; imported?: number }>(
        `/api/trainer/athletes/${athleteId}/sync`,
        { method: "POST" },
      );
      forgetApiCache("/api/trainer");
      refreshProfile();
      refreshState();
      setExtraWorkouts([]);
      setCursor(undefined);
      const imported = res.imported ?? 0;
      showToast(
        "success",
        imported > 0
          ? `Подтянуто ${imported} ${pluralRu(imported, "пробежка", "пробежки", "пробежек")}`
          : "Часы проверены, новых пробежек нет",
      );
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : "Не удалось обновить часы");
    } finally {
      setSyncing(false);
    }
  }

  async function handleLoadMoreRuns() {
    const activeCursor = cursor === undefined ? (profile?.nextCursor ?? null) : cursor;
    if (!activeCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await api<{ workouts: WorkoutRow[]; nextCursor: WorkoutCursor }>(
        `/api/trainer/athletes/${athleteId}?beforeDate=${encodeURIComponent(activeCursor.beforeDate)}&beforeId=${activeCursor.beforeId}`,
      );
      setExtraWorkouts((prev) => [...prev, ...res.workouts]);
      setCursor(res.nextCursor ?? null);
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : "Не удалось загрузить пробежки");
    } finally {
      setLoadingMore(false);
    }
  }

  if (error) {
    return (
      <section className="ds-block ds-pad">
        <b style={{ fontSize: 17 }}>Спортсмен не найден</b>
        <p className="ds-sub">{error}</p>
        <Link className="ds-link" to="/trainer">
          ‹ Группа
        </Link>
      </section>
    );
  }
  if (!profile) {
    return (
      <div className="ds-screen">
        <div className="skeleton-block" style={{ height: 56, width: 240 }} />
        <div
          className="skeleton-block"
          style={{ height: 320, borderRadius: 16 }}
        />
      </div>
    );
  }

  const roster = state?.roster ?? [];
  const rosterIndex = roster.findIndex((item) => item.id === athleteId);
  const prevAthlete = rosterIndex > 0 ? roster[rosterIndex - 1]! : null;
  const nextAthlete =
    rosterIndex >= 0 && rosterIndex < roster.length - 1
      ? roster[rosterIndex + 1]!
      : null;
  const tabSuffix = activeTab === "overview" ? "" : `?tab=${activeTab}`;

  const latest = profile.workouts[0];
  const fitness = state?.fitness ?? null;
  const feelings = state?.feelings;
  const allLoadedWorkouts = [...profile.workouts, ...extraWorkouts];
  const activeCursor = cursor === undefined ? (profile.nextCursor ?? null) : cursor;
  const totalWorkoutsCount = profile.stats?.allTime?.workout_count ?? allLoadedWorkouts.length;
  const series = state?.fitness_series ?? [];
  const conclusion = fitness ? fitnessConclusion(series, fitness.zone) : null;

  const fitPanel = (
    <div className="fit-panel">
      <div className="fit-legend">
        <span>
          <i style={{ background: "var(--accent)" }} />
          форма {fitness ? Math.round(fitness.ctl) : ""}
        </span>
        <span>
          <i style={{ background: "var(--warn)" }} />
          усталость {fitness ? Math.round(fitness.atl) : ""}
        </span>
        <span>
          <i className="sq" style={{ background: "var(--success)" }} />
          свежий
        </span>
        <span>
          <i className="sq" style={{ background: "var(--warn)" }} />
          перегруз
        </span>
      </div>
      <FitnessChart series={series} />
      {conclusion ? (
        <p className="fit-concl">
          {conclusion.trend} <span>{conclusion.fresh}</span>
        </p>
      ) : null}
    </div>
  );

  return (
    <div className="ds-screen" style={{ gap: 18 }}>
      <div className="athlete-topbar">
        {isTelegramMiniApp ? (
          <span />
        ) : (
          <Link to="/trainer" className="ds-link">
            ‹ Группа
          </Link>
        )}
        {roster.length > 1 ? (
          <div className="athlete-switcher" aria-label="Переключение спортсмена">
            <Link
              to={prevAthlete ? `/trainer/athletes/${prevAthlete.id}${tabSuffix}` : "#"}
              className={`athlete-switcher-step${prevAthlete ? "" : " is-disabled"}`}
              aria-label={prevAthlete ? `Предыдущий: ${prevAthlete.full_name}` : "Нет предыдущего"}
              tabIndex={prevAthlete ? 0 : -1}
            >
              ‹
            </Link>
            <select
              aria-label="Выбрать спортсмена"
              value={athleteId}
              onChange={(event) => navigate(`/trainer/athletes/${event.target.value}${tabSuffix}`)}
            >
              {roster.map((member) => (
                <option key={member.id} value={member.id}>
                  {member.full_name}
                </option>
              ))}
            </select>
            <Link
              to={nextAthlete ? `/trainer/athletes/${nextAthlete.id}${tabSuffix}` : "#"}
              className={`athlete-switcher-step${nextAthlete ? "" : " is-disabled"}`}
              aria-label={nextAthlete ? `Следующий: ${nextAthlete.full_name}` : "Нет следующего"}
              tabIndex={nextAthlete ? 0 : -1}
            >
              ›
            </Link>
          </div>
        ) : null}
      </div>

      <div className="athlete-head">
        <UserAvatar
          fullName={profile.athlete.full_name}
          avatarUrl={profile.athlete.avatar_url}
          className="athlete-head-avatar"
        />
        <div style={{ minWidth: 0, flex: 1 }}>
          <h1 className="ds-title">{profile.athlete.full_name}</h1>
          <p className="ds-sub" style={{ marginTop: 2 }}>
            {latest
              ? `последняя пробежка ${formatAgo(latest.start_date)}`
              : "пробежек пока нет"}
          </p>
          <div className="athlete-sync-row">
            {profile.athlete.provider === "intervals" ? (
              <>
                {profile.athlete.last_sync_error ? (
                  <span className="sync-off">сбой синхронизации часов</span>
                ) : profile.athlete.last_synced_at ? (
                  <span>часы обн. {formatAgo(profile.athlete.last_synced_at)}</span>
                ) : (
                  <span>часы подключены</span>
                )}
                <button
                  type="button"
                  className="cy-link"
                  disabled={syncing}
                  onClick={() => void handleSyncWatch()}
                >
                  {syncing ? "обновляем…" : "Обновить с часов"}
                </button>
              </>
            ) : (
              <span>часы не подключены</span>
            )}
            {state ? (
              <>
                <span>·</span>
                <button
                  type="button"
                  className="athlete-bd"
                  style={{ marginTop: 0, padding: 0 }}
                  onClick={() => setBirthdayOpen(true)}
                >
                  {state.birthday
                    ? `ДР ${state.birthday.day} ${MONTHS_GEN[state.birthday.month - 1]}${state.birthday.hidden ? " (скрыт)" : ""}`
                    : "+ день рождения"}
                </button>
              </>
            ) : null}
          </div>
        </div>
      </div>

      {birthdayOpen ? (
        <BirthdayDialog
          endpoint={`/api/trainer/athletes/${athleteId}/birthday`}
          initial={state?.birthday ?? { day: null, month: null, hidden: false }}
          title={`День рождения · ${profile.athlete.full_name}`}
          onClose={() => setBirthdayOpen(false)}
          onSaved={() => refreshState()}
        />
      ) : null}

      {state ? (
        <div className="athlete-brief-grid">
          <CoachBriefField
            title="Задание на неделю"
            visibility="видит спортсмен"
            placeholder="Например: 35 км, вторник 5×1000 по 4:15, длительная 14 км спокойно"
            emptyHint="Ориентир на неделю для спортсмена и вашего разбора."
            addLabel="+ Добавить задание"
            endpoint={`/api/trainer/athletes/${athleteId}/weekly-focus`}
            initial={state.weekly_focus ?? ""}
            responseKey="weekly_focus"
          />
          <CoachBriefField
            title="Заметка тренера"
            visibility="видите только вы"
            placeholder="Травмы, ограничения, особенности пульса, цели сезона"
            emptyHint="Травмы, ограничения, цели — всегда под рукой в разборе."
            addLabel="+ Добавить заметку"
            endpoint={`/api/trainer/athletes/${athleteId}/note`}
            initial={state.note}
            responseKey="note"
          />
        </div>
      ) : null}

      <div className="ds-seg" role="tablist" aria-label="Разделы карточки спортсмена">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "overview"}
          onClick={() => selectTab("overview")}
        >
          Обзор
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "runs"}
          onClick={() => selectTab("runs")}
        >
          Пробежки{totalWorkoutsCount > 0 ? ` · ${totalWorkoutsCount}` : ""}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "starts"}
          onClick={() => selectTab("starts")}
        >
          Старты и здоровье
        </button>
      </div>

      {activeTab === "overview" ? (
        <>
          <div>
            <div className="ds-grp">
              <span>Состояние</span>
              <span>видите только вы</span>
            </div>
            <div className="ds-list fit-state">
              <button
                type="button"
                className="ds-li fit-row"
                disabled={!feelings?.runs?.length}
                aria-expanded={showFeelings}
                onClick={() => {
                  const next = new URLSearchParams(search);
                  if (showFeelings) next.delete("feelings");
                  else next.set("feelings", "1");
                  setSearch(next, { replace: true, preventScrollReset: true });
                }}
              >
                <div className="ds-m">
                  <b>Самочувствие</b>
                  <span>
                    {!feelings || feelings.marked === 0
                      ? "за 2 недели отметок нет"
                      : [
                          feelings.hard ? `«тяжело» — ${feelings.hard}` : null,
                          feelings.pain ? `боль — ${feelings.pain}` : null,
                        ]
                          .filter(Boolean)
                          .join(" · ") || "за 2 недели без жалоб"}
                  </span>
                </div>
                {feelings && (feelings.hard || feelings.pain) ? (
                  <span className="ds-pill ds-pill-warn">внимание</span>
                ) : null}
                {feelings?.runs?.length ? <span aria-hidden="true">{showFeelings ? "−" : "+"}</span> : null}
              </button>
              {showFeelings &&
                feelings?.runs?.map((run) => (
                  <Link key={run.id} className="ds-li feeling-run" to={`/trainer/workouts/${run.id}`}>
                    <div className="ds-m">
                      <b>{run.name}</b>
                      <span>
                        {[
                          new Date(run.date).toLocaleDateString("ru-RU", {
                            day: "numeric",
                            month: "short",
                            timeZone: "Asia/Yekaterinburg",
                          }),
                          run.effort === "hard" ? "тяжело" : run.effort === "easy" ? "легко" : run.effort ? "нормально" : null,
                          run.pain === "light" ? "лёгкая боль" : run.pain ? "ничего не болит" : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </div>
                    <span aria-hidden="true">›</span>
                  </Link>
                ))}
              <button
                type="button"
                className="ds-li fit-row"
                aria-expanded={fitOpen === "tsb"}
                disabled={!fitness}
                onClick={() => setFitOpen((value) => (value === "tsb" ? null : "tsb"))}
              >
                <div className="ds-m">
                  <b>Свежесть</b>
                  <span style={{ color: fitness ? FRESH[fitness.zone].tone : undefined }}>
                    {fitness ? FRESH[fitness.zone].text : "нет данных о нагрузке"}
                  </span>
                </div>
                <div className="ds-v">{fitness ? signed(fitness.tsb) : "—"}</div>
                {fitness ? <i className="cy-chev" aria-hidden="true" /> : null}
              </button>
              {fitOpen === "tsb" && fitness ? fitPanel : null}
              <button
                type="button"
                className="ds-li fit-row"
                aria-expanded={fitOpen === "ctl"}
                disabled={!fitness}
                onClick={() => setFitOpen((value) => (value === "ctl" ? null : "ctl"))}
              >
                <div className="ds-m">
                  <b>Форма · Усталость</b>
                  <span>
                    {fitness
                      ? `форма за неделю ${signed(fitness.ramp7, 1)}`
                      : "нет данных о нагрузке"}
                    {fitness && fitness.ramp7 > 6 ? " — быстро" : ""}
                  </span>
                </div>
                <div className="ds-v">
                  {fitness ? `${fitness.ctl} · ${fitness.atl}` : "—"}
                </div>
                {fitness ? <i className="cy-chev" aria-hidden="true" /> : null}
              </button>
              {fitOpen === "ctl" && fitness ? fitPanel : null}
            </div>
          </div>

          <CyclesBlock athleteId={athleteId} initialLevel={initialCycle} />

          {profile.workouts.length ? (
            <div>
              <div className="ds-grp">
                <span>Последние пробежки</span>
                <button
                  type="button"
                  className="ds-link cy-more"
                  onClick={() => selectTab("runs")}
                >
                  Все ({totalWorkoutsCount}) ›
                </button>
              </div>
              <div className="ds-list">
                {profile.workouts.slice(0, 3).map((workout) => {
                  const badge = workoutStatusBadge(workout);
                  return (
                    <Link
                      key={workout.id}
                      className="ds-li"
                      to={`/trainer/workouts/${workout.id}`}
                    >
                      <div className="ds-m">
                        <b>{workout.name}</b>
                        <span>
                          {formatAgo(workout.start_date)} ·{" "}
                          {formatPace(workout.average_speed).replace("/км", " /км")}
                        </span>
                      </div>
                      <span className={`ds-pill ${badge.cls}`}>{badge.text}</span>
                      <div className="ds-v">
                        {formatKm(workout.distance_meters)}
                        <small>км</small>
                      </div>
                    </Link>
                  );
                })}
              </div>
            </div>
          ) : null}
        </>
      ) : null}

      {activeTab === "runs" ? (
        <div>
          {allLoadedWorkouts.length ? (
            <>
              <div className="ds-list">
                {allLoadedWorkouts.map((workout) => {
                  const badge = workoutStatusBadge(workout);
                  return (
                    <Link
                      key={workout.id}
                      className="ds-li"
                      to={`/trainer/workouts/${workout.id}`}
                    >
                      <div className="ds-m">
                        <b>{workout.name}</b>
                        <span>
                          {formatAgo(workout.start_date)} ·{" "}
                          {formatPace(workout.average_speed).replace("/км", " /км")}
                          {workout.average_heartrate
                            ? ` · ЧСС ${Math.round(workout.average_heartrate)}`
                            : ""}
                        </span>
                      </div>
                      <span className={`ds-pill ${badge.cls}`}>{badge.text}</span>
                      <div className="ds-v">
                        {formatKm(workout.distance_meters)}
                        <small>км</small>
                      </div>
                    </Link>
                  );
                })}
              </div>
              {activeCursor ? (
                <div className="runs-more">
                  <button
                    type="button"
                    className="ds-link"
                    disabled={loadingMore}
                    onClick={() => void handleLoadMoreRuns()}
                  >
                    {loadingMore ? "Загружаем…" : "Показать более ранние пробежки"}
                  </button>
                </div>
              ) : null}
            </>
          ) : (
            <section className="ds-block ds-pad">
              <p className="ds-sub" style={{ margin: 0 }}>
                У спортсмена пока нет загруженных пробежек.
              </p>
            </section>
          )}
        </div>
      ) : null}

      {activeTab === "starts" ? (
        <>
          <div>
            <div className="ds-grp">
              <span>Старты и рекорды</span>
              {state?.next_start_days != null ? (
                <span>
                  {state.next_start_days === 0
                    ? "старт сегодня"
                    : `до старта ${state.next_start_days} ${pluralRu(state.next_start_days, "день", "дня", "дней")}`}
                </span>
              ) : null}
            </div>
            <ResultsPanel athleteId={athleteId} viewer="trainer" />
          </div>

          <CoachHealthBlock athleteId={athleteId} part="cycle" />
          <CoachHealthBlock athleteId={athleteId} part="labs" />
        </>
      ) : null}
    </div>
  );
}
