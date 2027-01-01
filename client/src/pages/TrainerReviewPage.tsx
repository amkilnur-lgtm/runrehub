import { useContext, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";

import { api } from "../api";
import { lapDistanceColumn } from "../lap-distance";
import { useToast } from "../components/ToastProvider";
import { useTelegramDraft } from "../hooks/useTelegramDraft";
import { ReviewCountContext } from "../components/AppLayout";
import { ReviewChart } from "../components/ReviewChart";
import { UserAvatar } from "../components/UserAvatar";
import { forgetApiCache, useApi } from "../hooks/useApi";
import { clubDay, formatAgo, formatDuration, formatKm, formatPace } from "../lib";
import type { WorkoutData } from "../types/workout";
import {
  formatLapTime,
  buildHrSummary,
  buildPaceSummary,
  heartRateZones,
  HrZonesBar,
} from "./WorkoutPage";

// «Разбор»: пробежки за 3 клубных дня + страховочный список за 4–10 дней.
// Контекст спортсмена виден сразу, штатные пробежки закрываются в 1 тап («👍 Принято»),
// навигация очереди сохраняется в ?workout=:id.

const EFFORT_LABEL = {
  easy: "Легко",
  normal: "Нормально",
  hard: "Тяжело",
} as const;
const WEEKDAYS = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];

const QUICK_TEMPLATES = [
  "Ровно по заданию, молодец!",
  "Лёгкие держи спокойнее по пульсу",
  "Отличная работа по отрезкам",
  "Как самочувствие и ноги после?",
];

const FRESHNESS_BADGE = {
  fresh: { cls: "ds-pill-good", label: "свежий" },
  neutral: { cls: "ds-pill-soft", label: "норма" },
  productive: { cls: "ds-pill-soft", label: "рост формы" },
  overload: { cls: "ds-pill-danger", label: "перегруз" },
} as const;

function whenLabel(iso: string) {
  const date = clubDay(iso);
  const time = new Date(iso).toLocaleTimeString("ru-RU", {
    timeZone: "Asia/Yekaterinburg",
    hour: "2-digit",
    minute: "2-digit",
  });
  const days = Math.round((clubDay().getTime() - date.getTime()) / 86_400_000);
  if (days === 0) return `сегодня, ${time}`;
  if (days === 1) return `вчера, ${time}`;
  if (days <= 6) return `${WEEKDAYS[date.getDay()]}, ${time}`;
  return `${new Date(iso).toLocaleDateString("ru-RU", {
    day: "numeric",
    month: "short",
    timeZone: "Asia/Yekaterinburg",
  })}, ${time}`;
}

type ReviewReply = { workoutId: number; body: string; previousMessage: string | null };

type ReviewQueueItem = {
  id: number;
  athlete_id: number;
  athlete_name: string;
  athlete_avatar_url: string | null;
  name: string;
  start_date: string;
  distance_meters: number;
  has_reply: boolean;
  feeling_effort: "easy" | "normal" | "hard" | null;
  feeling_pain: "none" | "light" | null;
  coach_note: string | null;
  weekly_focus: string | null;
  week_distance_meters: number;
  freshness: { tsb: number; zone: "fresh" | "neutral" | "productive" | "overload"; ramp7: number } | null;
};

export function TrainerReviewPage() {
  const showToast = useToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedWorkoutParam = Number(searchParams.get("workout") || 0) || null;
  const openOlderInitially = searchParams.get("older") === "1";

  const [lapsOpen, setLapsOpen] = useState(true);
  const [queue, setQueue] = useState<number[] | null>(null);
  const [primaryIds, setPrimaryIds] = useState<Set<number>>(new Set());
  const [doneIds, setDoneIds] = useState<Set<number>>(new Set());
  const [itemsById, setItemsById] = useState<Map<number, ReviewQueueItem>>(new Map());
  const [olderIds, setOlderIds] = useState<number[]>([]);
  const [olderOpen, setOlderOpen] = useState(openOlderInitially);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [replies, setReplies] = useState<Map<number, ReviewReply>>(new Map());
  const [index, setIndex] = useState(0);
  const [finishedView, setFinishedView] = useState(false);
  const [comment, setComment] = useState("");

  const actionPending = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const [sending, setSending] = useState(false);
  const [skipping, setSkipping] = useState(false);
  const [queueError, setQueueError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const setReviewCount = useContext(ReviewCountContext);
  useEffect(() => {
    if (!queue) return;
    let remainingPrimary = 0;
    for (const id of primaryIds) {
      if (!doneIds.has(id)) remainingPrimary += 1;
    }
    setReviewCount(remainingPrimary);
  }, [queue, primaryIds, doneIds, setReviewCount]);

  useEffect(() => {
    if (!pickerOpen) return undefined;
    function onPointerDown(event: MouseEvent) {
      if (pickerRef.current && !pickerRef.current.contains(event.target as Node)) {
        setPickerOpen(false);
      }
    }
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [pickerOpen]);

  useEffect(() => {
    api<{
      workoutIds: number[];
      replies: ReviewReply[];
      items?: ReviewQueueItem[];
      olderItems?: ReviewQueueItem[];
    }>("/api/trainer/review-queue")
      .then((res) => {
        setReplies(new Map(res.replies.map((reply) => [reply.workoutId, reply])));
        const map = new Map<number, ReviewQueueItem>();
        for (const item of res.items ?? []) map.set(item.id, item);
        for (const item of res.olderItems ?? []) map.set(item.id, item);
        setItemsById(map);

        const olderList = (res.olderItems ?? []).map((item) => item.id);
        setOlderIds(olderList);
        setPrimaryIds(new Set(res.workoutIds));

        const initialQueue = [...res.workoutIds];
        if (requestedWorkoutParam && !initialQueue.includes(requestedWorkoutParam) && olderList.includes(requestedWorkoutParam)) {
          initialQueue.push(requestedWorkoutParam);
        }
        setQueue(initialQueue);

        if (requestedWorkoutParam && initialQueue.includes(requestedWorkoutParam)) {
          setIndex(initialQueue.indexOf(requestedWorkoutParam));
          setFinishedView(false);
        } else {
          setIndex(0);
          setFinishedView(initialQueue.length === 0);
        }
      })
      .catch(() => setQueueError(true));
  }, [attempt]);

  const currentId = !finishedView && queue && index >= 0 && index < queue.length ? queue[index]! : null;

  // Держим текущую пробежку в ?workout=:id, чтобы возврат из карточки не сбрасывал очередь
  useEffect(() => {
    if (!queue) return;
    const currentParam = searchParams.get("workout");
    if (currentId) {
      if (currentParam !== String(currentId)) {
        const next = new URLSearchParams(searchParams);
        next.set("workout", String(currentId));
        next.delete("older");
        setSearchParams(next, { replace: true });
      }
    } else if (currentParam) {
      const next = new URLSearchParams(searchParams);
      next.delete("workout");
      setSearchParams(next, { replace: true });
    }
  }, [currentId, queue]);

  const { data, error, refresh } = useApi<WorkoutData & { feeling?: WorkoutData["feeling"] }>(
    currentId ? `/api/trainer/workouts/${currentId}` : null,
  );
  const workout = data && data.workout.id === currentId ? data : null;
  const queueItem = currentId ? (itemsById.get(currentId) ?? null) : null;
  const athleteReply = currentId ? (replies.get(currentId) ?? null) : null;

  const initialComment = athleteReply ? "" : (workout?.workout.coach_comment ?? "");
  const hasDraft = Boolean(comment.trim() && comment.trim() !== initialComment.trim());
  useTelegramDraft(hasDraft);
  const previous = athleteReply?.previousMessage?.trim() || workout?.workout.coach_comment?.trim();

  useEffect(() => {
    setLapsOpen(true);
    setComment(initialComment);
    setPickerOpen(false);
  }, [workout?.workout.id]);

  function findNextUnreviewedIndex(fromIndex: number, nextDone: Set<number>, list: number[]) {
    for (let step = 1; step <= list.length; step += 1) {
      const candidate = (fromIndex + step) % list.length;
      if (!nextDone.has(list[candidate]!)) return candidate;
    }
    return null;
  }

  function moveToIndex(nextIndex: number) {
    if (!queue || nextIndex < 0 || nextIndex >= queue.length) return;
    if (hasDraft && !window.confirm("Перейти к другой пробежке и сбросить неотправленный текст?")) return;
    setFinishedView(false);
    setIndex(nextIndex);
  }

  function deferLater() {
    if (!queue || !currentId) return;
    const nextIdx = findNextUnreviewedIndex(index, doneIds, queue);
    if (nextIdx === null || nextIdx === index) {
      showToast("info", "В очереди осталась только эта пробежка");
      return;
    }
    moveToIndex(nextIdx);
  }

  function openOlderWorkout(workoutId: number) {
    if (!queue) return;
    if (hasDraft && !window.confirm("Открыть другую пробежку и сбросить неотправленный текст?")) return;
    const existingIdx = queue.indexOf(workoutId);
    if (existingIdx >= 0) {
      setFinishedView(false);
      setIndex(existingIdx);
      return;
    }
    const nextQueue = [...queue, workoutId];
    setQueue(nextQueue);
    setFinishedView(false);
    setIndex(nextQueue.length - 1);
  }

  function insertTemplate(phrase: string) {
    setComment((prev) => {
      const trimmed = prev.trim();
      if (!trimmed) return phrase;
      const needsPunct = !/[.!?…]$/.test(trimmed);
      return `${trimmed}${needsPunct ? "." : ""} ${phrase}`;
    });
    textareaRef.current?.focus();
  }

  async function send() {
    if (!currentId || !queue || !comment.trim() || actionPending.current) return;
    actionPending.current = true;
    setSending(true);
    try {
      if (athleteReply) {
        await api(`/api/trainer/workouts/${currentId}/comments`, {
          method: "POST",
          body: JSON.stringify({ body: comment.trim(), channel: "coach" }),
        });
      } else {
        await api(`/api/trainer/workouts/${currentId}/comment`, {
          method: "PUT",
          body: JSON.stringify({ coachComment: comment.trim() }),
        });
      }
      forgetApiCache("/api/trainer");
      const nextDone = new Set(doneIds);
      nextDone.add(currentId);
      setDoneIds(nextDone);
      const nextIdx = findNextUnreviewedIndex(index, nextDone, queue);
      if (nextIdx === null) setFinishedView(true);
      else setIndex(nextIdx);
    } catch (err) {
      showToast(
        "error",
        err instanceof Error ? err.message : "Не удалось отправить",
      );
    } finally {
      actionPending.current = false;
      setSending(false);
    }
  }

  async function acknowledge() {
    if (!currentId || !queue || actionPending.current) return;
    if (hasDraft && !window.confirm("Отметить «Принято» без отправки набранного текста?")) return;
    actionPending.current = true;
    setSkipping(true);
    try {
      await api(`/api/trainer/review-queue/${currentId}/skip`, { method: "POST" });
      forgetApiCache("/api/trainer");
      const nextDone = new Set(doneIds);
      nextDone.add(currentId);
      setDoneIds(nextDone);
      showToast("success", "Принято — убрано из очереди");
      const nextIdx = findNextUnreviewedIndex(index, nextDone, queue);
      if (nextIdx === null) setFinishedView(true);
      else setIndex(nextIdx);
    } catch {
      showToast("error", "Не удалось отметить пробежку. Попробуйте ещё раз.");
    } finally {
      actionPending.current = false;
      setSkipping(false);
    }
  }

  if (queueError || error) {
    return (
      <div className="ds-screen">
        <h1 className="ds-title">Разбор</h1>
        <p role="alert">{queueError ? "Не удалось загрузить очередь" : "Не удалось загрузить пробежку"}</p>
        <button type="button" className="ds-btn ds-btn-2" onClick={() => {
          if (queueError) {
            setQueueError(false);
            setAttempt((value) => value + 1);
          } else refresh();
        }}>Повторить</button>
      </div>
    );
  }

  if (queue === null) {
    return (
      <div className="ds-screen">
        <div className="skeleton-block" style={{ height: 32, width: 200 }} />
        <div
          className="skeleton-block"
          style={{ height: 260, borderRadius: 16 }}
        />
      </div>
    );
  }

  const remainingOlder = olderIds
    .filter((id) => !doneIds.has(id) && id !== currentId)
    .map((id) => itemsById.get(id))
    .filter((item): item is ReviewQueueItem => Boolean(item));

  const olderSection = remainingOlder.length ? (
    <section className="review-older" aria-label="Неразобранные за 4–10 дней">
      <button
        type="button"
        className="ds-block ds-pad cy-toggle review-older-toggle"
        aria-expanded={olderOpen}
        onClick={() => setOlderOpen((open) => !open)}
      >
        <b>Неразобранные за 4–10 дней · {remainingOlder.length}</b>
        <span>{olderOpen ? "свернуть" : "показать"}</span>
        <i className="cy-chev" aria-hidden="true" />
      </button>
      {olderOpen ? (
        <div className="ds-list" style={{ marginTop: 8 }}>
          {remainingOlder.map((item) => (
            <button
              key={item.id}
              type="button"
              className="ds-li"
              onClick={() => openOlderWorkout(item.id)}
            >
              <UserAvatar fullName={item.athlete_name} avatarUrl={item.athlete_avatar_url} className="avatar-sm" />
              <div className="ds-m">
                <b>{item.athlete_name.split(" ")[0]} · {item.name}</b>
                <span>
                  {formatKm(item.distance_meters)} км · {formatAgo(item.start_date)}
                </span>
              </div>
              {item.has_reply ? (
                <span className="ds-pill ds-pill-accent">ответ</span>
              ) : item.feeling_pain === "light" ? (
                <span className="ds-pill ds-pill-warn">боль</span>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
    </section>
  ) : null;

  if (!currentId) {
    return (
      <div className="ds-screen">
        <h1 className="ds-title">Разбор</h1>
        <section className="ds-block ds-pad">
          <b style={{ fontSize: 17 }}>
            {queue.length ? "Всё разобрано" : "Разбирать нечего"}
          </b>
          <p className="ds-sub">
            {queue.length
              ? "Очередь за последние 3 дня пройдена."
              : "За последние 3 дня нет пробежек на разбор."}
          </p>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 14 }}>
            <Link className="ds-btn ds-btn-2" to="/trainer">
              К группе
            </Link>
            {queue.length > 0 ? (
              <button
                type="button"
                className="ds-btn ds-btn-3"
                onClick={() => {
                  setFinishedView(false);
                  setIndex(queue.length - 1);
                }}
              >
                ← Вернуться к последней
              </button>
            ) : null}
          </div>
        </section>
        {olderSection}
      </div>
    );
  }

  const name = workout?.workout.athlete_name ?? queueItem?.athlete_name ?? "";
  const firstName = name.split(" ")[0] ?? "";
  const athleteId = workout?.workout.athlete_id ?? queueItem?.athlete_id ?? null;
  const avatarUrl = queueItem?.athlete_avatar_url ?? workout?.workout.athlete_avatar_url ?? null;
  const workIds = new Set(workout?.structure?.work_lap_ids ?? []);
  const workLaps = (workout?.laps ?? []).filter((lap) => workIds.has(lap.id));
  const lapRows = workLaps.length
    ? workLaps
    : (workout?.laps ?? []).filter((lap) => lap.distance_meters >= 100);
  const hrZones = workout ? heartRateZones(workout.streams, workout.hr_zones) : null;
  const paceSummary = workout
    ? buildPaceSummary(workout.laps, workLaps, workout.structure)
    : null;
  const hrSummary = hrZones ? buildHrSummary(hrZones) : null;
  const feeling = workout?.feeling;
  const lapDistance = lapDistanceColumn(lapRows);

  const remainingInQueue = queue.filter((id) => !doneIds.has(id) && id !== currentId).length;
  const isLastRemaining = remainingInQueue === 0;
  const isCurrentDone = doneIds.has(currentId);

  return (
    <div className="ds-screen review-screen" style={{ gap: 18 }}>
      <div>
        <div className="review-top">
          <div className="review-nav" ref={pickerRef}>
            <button
              type="button"
              className="review-step-btn"
              aria-label="Предыдущая пробежка"
              disabled={index <= 0 || sending || skipping}
              onClick={() => moveToIndex(index - 1)}
            >
              ‹
            </button>
            <button
              type="button"
              className="review-picker-btn"
              aria-expanded={pickerOpen}
              onClick={() => setPickerOpen((open) => !open)}
            >
              <span>
                Разбор · {index + 1} из {queue.length}
              </span>
              <i className="cy-chev" aria-hidden="true" />
            </button>
            {pickerOpen ? (
              <div className="review-picker-popover" role="menu">
                {queue.map((id, pos) => {
                  const item = itemsById.get(id);
                  const done = doneIds.has(id);
                  const active = pos === index;
                  return (
                    <button
                      key={id}
                      type="button"
                      className={`review-picker-item${active ? " is-active" : ""}`}
                      onClick={() => {
                        setPickerOpen(false);
                        moveToIndex(pos);
                      }}
                    >
                      <span className="review-picker-num">{done ? "✓" : pos + 1}</span>
                      <span className="review-picker-text">
                        <b>{item ? item.athlete_name.split(" ")[0] : `#${id}`}</b>
                        {item ? ` · ${formatKm(item.distance_meters)} км · ${item.name}` : ""}
                      </span>
                      {item?.has_reply ? (
                        <span className="ds-pill ds-pill-accent">ответ</span>
                      ) : item?.feeling_pain === "light" ? (
                        <span className="ds-pill ds-pill-warn">боль</span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>

          <button
            type="button"
            className="ds-btn ds-btn-3"
            style={{ height: 44 }}
            disabled={!workout || sending || skipping || remainingInQueue === 0}
            onClick={deferLater}
          >
            Позже →
          </button>
        </div>
        <div className="review-prog" aria-hidden="true">
          {queue.map((id, position) => (
            <i
              key={id}
              className={
                doneIds.has(id)
                  ? "is-done"
                  : position === index
                    ? "is-current"
                    : undefined
              }
            />
          ))}
        </div>
      </div>

      {!workout ? (
        <div
          className="skeleton-block"
          style={{ height: 240, borderRadius: 16 }}
        />
      ) : (
        <div className="review-layout">
          <div className="review-analysis">
            <div className="review-who">
              {athleteId ? (
                <Link to={`/trainer/athletes/${athleteId}`} aria-label={`Карточка ${name}`}>
                  <UserAvatar
                    fullName={name}
                    avatarUrl={avatarUrl}
                    className="avatar-sm review-avatar"
                  />
                </Link>
              ) : (
                <UserAvatar
                  fullName={name}
                  avatarUrl={avatarUrl}
                  className="avatar-sm review-avatar"
                />
              )}
              <div style={{ minWidth: 0, flex: 1 }}>
                <h1 className="ds-title" style={{ fontSize: 22 }}>
                  {athleteId ? (
                    <Link className="review-athlete-link" to={`/trainer/athletes/${athleteId}`}>
                      {firstName}
                    </Link>
                  ) : (
                    firstName
                  )}{" "}
                  · {workout.workout.name}
                </h1>
                <p className="ds-sub" style={{ marginTop: 2 }}>
                  {whenLabel(workout.workout.start_date)} ·{" "}
                  <Link
                    className="ds-link"
                    style={{ fontSize: 14.5 }}
                    to={`/trainer/workouts/${currentId}`}
                  >
                    весь разбор ›
                  </Link>
                </p>
              </div>
              {isCurrentDone ? <span className="ds-pill ds-pill-good">Разобрано</span> : null}
            </div>

            {queueItem && (queueItem.weekly_focus || queueItem.coach_note || queueItem.freshness || queueItem.week_distance_meters > 0) ? (
              <section className="ds-block ds-pad review-ctx" aria-label="Контекст спортсмена">
                <div className="review-ctx-pills">
                  {queueItem.freshness ? (
                    <span className={`ds-pill ${FRESHNESS_BADGE[queueItem.freshness.zone].cls}`}>
                      Свежесть {queueItem.freshness.tsb > 0 ? `+${queueItem.freshness.tsb}` : queueItem.freshness.tsb} · {FRESHNESS_BADGE[queueItem.freshness.zone].label}
                    </span>
                  ) : null}
                  <span className="ds-pill ds-pill-soft">
                    Неделя: {formatKm(queueItem.week_distance_meters)} км
                  </span>
                  {athleteId ? (
                    <Link className="review-ctx-cardlink" to={`/trainer/athletes/${athleteId}`}>
                      Карточка ›
                    </Link>
                  ) : null}
                </div>
                {queueItem.weekly_focus ? (
                  <p className="review-ctx-line">
                    <b>Задание:</b> {queueItem.weekly_focus}
                  </p>
                ) : null}
                {queueItem.coach_note ? (
                  <p className="review-ctx-line is-muted">
                    <b>Заметка:</b> {queueItem.coach_note}
                  </p>
                ) : null}
              </section>
            ) : null}

            <div className="workout-stats">
              <div className="ds-big">
                {formatKm(workout.workout.distance_meters, 2)}
                <small>км</small>
              </div>
              <div className="workout-stats-row">
                <div>
                  <span>время</span>
                  <b>
                    {formatDuration(
                      Math.round(workout.workout.moving_time_seconds),
                    )}
                  </b>
                </div>
                <div>
                  <span>темп /км</span>
                  <b>
                    {formatPace(workout.workout.average_speed).replace("/км", "")}
                  </b>
                </div>
                <div>
                  <span>пульс</span>
                  <b>
                    {workout.workout.average_heartrate
                      ? Math.round(workout.workout.average_heartrate)
                      : "—"}
                  </b>
                </div>
              </div>
            </div>

            {feeling?.effort || feeling?.pain ? (
              <section
                className="ds-block ds-pad"
                aria-label="Самочувствие спортсмена"
              >
                <div className="feel-row" style={{ marginTop: 0 }}>
                  {feeling.effort ? (
                    <span
                      className={`feel-tag${feeling.effort === "hard" ? " is-warn" : ""}`}
                    >
                      {EFFORT_LABEL[feeling.effort]}
                    </span>
                  ) : null}
                  {feeling.pain === "light" ? (
                    <span className="feel-tag is-warn">Лёгкая боль</span>
                  ) : null}
                  {feeling.pain === "none" ? (
                    <span className="feel-tag">Ничего не болит</span>
                  ) : null}
                </div>
              </section>
            ) : null}

            {/* главный график по типу пробежки — сразу под самочувствием */}
            <ReviewChart workout={workout} workLaps={workLaps} />

            {paceSummary || hrSummary || hrZones ? (
              <section
                className="ds-block ds-pad review-how"
                aria-label="Как прошла"
              >
                {paceSummary ? (
                  <p>
                    <b>Темп</b> {paceSummary.replace(/^Темп /, "")}
                  </p>
                ) : null}
                {hrSummary ? (
                  <p>
                    <b>Пульс</b> {hrSummary}
                  </p>
                ) : null}
                {hrZones ? <HrZonesBar zones={hrZones} /> : null}
              </section>
            ) : null}

            {lapRows.length ? (
              <section
                className="ds-block ds-pad"
                aria-label={workLaps.length ? "Рабочие отрезки" : "Круги"}
              >
                <button
                  type="button"
                  className="cy-toggle"
                  aria-expanded={lapsOpen}
                  onClick={() => setLapsOpen((value) => !value)}
                >
                  <b>
                    {workLaps.length ? "Рабочие отрезки" : "Круги"} ·{" "}
                    {lapRows.length}
                  </b>
                  <span>{lapsOpen ? "свернуть" : "развернуть"}</span>
                  <i className="cy-chev" aria-hidden="true" />
                </button>
                {lapsOpen ? (
                  <table className="ds-laps" data-mixed-distance={lapDistance.mixed || undefined} style={{ marginTop: 6 }}>
                    <thead>
                      <tr>
                        <th scope="col">#</th>
                        <th scope="col">{lapDistance.header}</th>
                        <th scope="col">Время</th>
                        <th scope="col">Темп</th>
                        <th scope="col">ЧСС ср.</th>
                      </tr>
                    </thead>
                    <tbody>
                      {lapRows.map((lap, position) => (
                        <tr key={lap.id} className="is-work">
                          <td>{position + 1}</td>
                          <td>{lapDistance.format(lap.distance_meters)}</td>
                          <td>{formatLapTime(lap.elapsed_time_seconds)}</td>
                          <td>
                            <span className="lap-pace">
                              {formatPace(lap.average_speed).replace("/км", "")}
                            </span>
                          </td>
                          <td>
                            {lap.average_heartrate
                              ? Math.round(lap.average_heartrate)
                              : "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : null}
              </section>
            ) : null}
          </div>

          <div className="review-response">
            {athleteReply ? (
              <section className="ds-block ds-pad review-reply" aria-label="Сообщение спортсмена">
                {previous ? <p className="review-prev">Вы ранее написали «{previous}»</p> : null}
                <span className="ds-pill ds-pill-accent">{previous ? "Ответ спортсмена" : "Сообщение спортсмена"}</span>
                <p>«{athleteReply.body}»</p>
              </section>
            ) : null}

            <div className="review-chips" aria-label="Быстрые фразы">
              {QUICK_TEMPLATES.map((phrase) => (
                <button
                  key={phrase}
                  type="button"
                  className="review-chip"
                  disabled={sending || skipping}
                  onClick={() => insertTemplate(phrase)}
                >
                  {phrase}
                </button>
              ))}
            </div>

            <label className="review-comment">
              <span>
                {athleteReply
                  ? "Ваш ответ"
                  : "Сообщение спортсмену"}
              </span>
              <textarea
                ref={textareaRef}
                readOnly={sending || skipping}
                value={comment}
                onChange={(event) => setComment(event.target.value)}
                placeholder="Что получилось, что поправить в следующий раз"
                rows={4}
              />
            </label>

            <div className="review-bar">
              <div className="review-bar-inner">
                <button
                  type="button"
                  className="ds-btn ds-btn-2 review-ack-btn"
                  disabled={!workout || sending || skipping}
                  title="Закрыть штатную пробежку без сообщения"
                  onClick={() => void acknowledge()}
                >
                  {skipping ? "Сохраняем…" : "👍 Принято"}
                </button>
                <button
                  type="button"
                  className="ds-btn ds-btn-1 review-send-btn"
                  disabled={!workout || sending || skipping}
                  onClick={() => comment.trim() ? void send() : textareaRef.current?.focus()}
                >
                  {sending
                    ? "Отправляем…"
                    : !comment.trim()
                      ? (athleteReply ? "Написать ответ" : "Написать комментарий")
                      : isLastRemaining
                        ? "Отправить"
                        : "Отправить и дальше"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {olderSection}
    </div>
  );
}
