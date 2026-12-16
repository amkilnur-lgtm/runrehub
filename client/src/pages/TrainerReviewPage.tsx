import { useContext, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";

import { api } from "../api";
import { lapDistanceColumn } from "../lap-distance";
import { useToast } from "../components/ToastProvider";
import { useTelegramDraft } from "../hooks/useTelegramDraft";
import { ReviewCountContext } from "../components/AppLayout";
import { ReviewChart } from "../components/ReviewChart";
import { UserAvatar } from "../components/UserAvatar";
import { forgetApiCache, useApi } from "../hooks/useApi";
import { clubDay, formatDuration, formatKm, formatPace } from "../lib";
import type { WorkoutData } from "../types/workout";
import {
  formatLapTime,
  buildHrSummary,
  buildPaceSummary,
  heartRateZones,
  HrZonesBar,
} from "./WorkoutPage";

// «Разбор»: пробежки за три дня, сначала личные ответы.
// Главное действие одно: «Отправить и дальше».

const EFFORT_LABEL = {
  easy: "Легко",
  normal: "Нормально",
  hard: "Тяжело",
} as const;
const WEEKDAYS = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];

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
  return `${WEEKDAYS[date.getDay()]}, ${time}`;
}

type ReviewReply = { workoutId: number; body: string; previousMessage: string | null };

export function TrainerReviewPage() {
  const showToast = useToast();
  // очередь фиксируем на время разбора: отправленные уходят, порядок не прыгает
  // круги развёрнуты сразу — тренер смотрит их всегда
  const [lapsOpen, setLapsOpen] = useState(true);
  const [queue, setQueue] = useState<number[] | null>(null);
  // ответы спортсменов в обсуждении: на них тренер отвечает в то же обсуждение
  const [replies, setReplies] = useState<Map<number, ReviewReply>>(new Map());
  const [index, setIndex] = useState(0);
  const [comment, setComment] = useState("");
  // Два нажатия могут прийти до обновления disabled в DOM.
  const actionPending = useRef(false);
  const [sending, setSending] = useState(false);
  const [skipping, setSkipping] = useState(false);
  const [queueError, setQueueError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const setReviewCount = useContext(ReviewCountContext);
  useEffect(() => {
    if (queue) setReviewCount(queue.length - index);
  }, [queue, index, setReviewCount]);

  useEffect(() => {
    api<{
      workoutIds: number[];
      replies: ReviewReply[];
    }>("/api/trainer/review-queue")
      .then((res) => {
        setReplies(
          new Map(res.replies.map((reply) => [reply.workoutId, reply])),
        );
        setQueue(res.workoutIds);
      })
      .catch(() => setQueueError(true));
  }, [attempt]);

  const currentId = queue && index < queue.length ? queue[index]! : null;
  const { data, error, refresh } = useApi<WorkoutData & { feeling?: WorkoutData["feeling"] }>(
    currentId ? `/api/trainer/workouts/${currentId}` : null,
  );
  const workout = data && data.workout.id === currentId ? data : null;

  const athleteReply = currentId ? (replies.get(currentId) ?? null) : null;

  const initialComment = athleteReply ? "" : (workout?.workout.coach_comment ?? "");
  const hasDraft = Boolean(comment.trim() && comment.trim() !== initialComment.trim());
  useTelegramDraft(hasDraft);
  const previous = athleteReply?.previousMessage?.trim() || workout?.workout.coach_comment?.trim();

  useEffect(() => {
    setLapsOpen(true);
    setComment(initialComment);
  }, [workout?.workout.id]);

  async function send() {
    if (!currentId || !comment.trim() || actionPending.current) return;
    actionPending.current = true;
    setSending(true);
    try {
      if (athleteReply) {
        // ответ на сообщение спортсмена — в обсуждение пробежки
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
      setIndex((value) => value + 1);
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

  async function skip() {
    if (!currentId || actionPending.current) return;
    if (hasDraft && !window.confirm("Пропустить тренировку и удалить неотправленный текст?")) return;
    actionPending.current = true;
    setSkipping(true);
    try {
      await api(`/api/trainer/review-queue/${currentId}/skip`, { method: "POST" });
      forgetApiCache("/api/trainer");
      setIndex((value) => value + 1);
    } catch {
      showToast("error", "Не удалось пропустить пробежку. Попробуйте ещё раз.");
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
          <Link
            className="ds-btn ds-btn-2"
            style={{ marginTop: 14 }}
            to="/trainer"
          >
            К группе
          </Link>
        </section>
      </div>
    );
  }

  const name = workout?.workout.athlete_name ?? "";
  const firstName = name.split(" ")[0] ?? "";
  const workIds = new Set(workout?.structure?.work_lap_ids ?? []);
  const workLaps = (workout?.laps ?? []).filter((lap) => workIds.has(lap.id));
  // у интервалов — рабочие отрезки, у ровной пробежки — все круги (без огрызков)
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
  const isLast = index === queue.length - 1;

  return (
    <div className="ds-screen review-screen" style={{ gap: 18 }}>
      <div>
        <div className="review-top">
          <span>
            Разбор · {index + 1} из {queue.length}
          </span>
          <button
            type="button"
            className="ds-btn ds-btn-3"
            style={{ height: 44 }}
            disabled={!workout || sending || skipping}
            onClick={() => void skip()}
          >
            {skipping ? "Пропускаем…" : "Пропустить"}
          </button>
        </div>
        <div className="review-prog" aria-hidden="true">
          {queue.map((id, position) => (
            <i key={id} className={position <= index ? "is-done" : undefined} />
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
              <UserAvatar
                fullName={name}
                avatarUrl={null}
                className="avatar-sm review-avatar"
              />
              <div style={{ minWidth: 0 }}>
                <h1 className="ds-title" style={{ fontSize: 22 }}>
                  {firstName} · {workout.workout.name}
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
            </div>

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
            <label className="review-comment">
              <span>
                {athleteReply
                  ? "Ваш ответ"
                  : "Сообщение спортсмену"}
              </span>
              <textarea
                readOnly={sending || skipping}
                value={comment}
                onChange={(event) => setComment(event.target.value)}
                placeholder="Что получилось, что поправить в следующий раз"
                rows={5}
              />
            </label>
            <div className="review-bar">
              <button
                type="button"
                className="ds-btn ds-btn-1 ds-btn-full"
                disabled={!workout || sending || skipping}
                onClick={() => comment.trim() ? void send() : document.querySelector<HTMLTextAreaElement>(".review-comment textarea")?.focus()}
              >
                {sending
                  ? "Отправляем…"
                  : !comment.trim() ? (athleteReply ? "Написать ответ" : "Написать комментарий")
                  : isLast
                    ? "Отправить"
                    : "Отправить и дальше"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
