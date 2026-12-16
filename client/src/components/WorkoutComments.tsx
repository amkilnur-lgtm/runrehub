import { useEffect, useRef, useState } from "react";

import { useTelegramDraft } from "../hooks/useTelegramDraft";
import { api } from "../api";
import { useToast } from "./ToastProvider";
import { UserAvatar } from "./UserAvatar";
import { formatAgo } from "../lib";

export type WorkoutCommentItem = {
  id: number;
  body: string;
  created_at: string;
  author_id: number;
  author_name: string;
  author_username: string;
  author_avatar_url: string | null;
  author_is_trainer: boolean;
  can_delete: boolean;
};

type WorkoutCommentsProps = {
  workoutId: number;
  // "athlete" — эндпоинты кабинета атлета, "trainer" — тренерские (с модерацией)
  viewer: "athlete" | "trainer";
  onCountChange?: (count: number) => void;
  // поле ввода скрыто за текстовой кнопкой «Ответить» (экран тренировки, client/DESIGN.md)
  collapsed?: boolean;
  // подпись кнопки, пока в обсуждении пусто («Написать тренеру»); иначе — «Ответить»
  emptyLabel?: string;
  // кто увидит сообщение — обсуждение общее, не личное
  hint?: string;
  // готовый текст (поздравление со страницы одногруппника) — поле открыто сразу
  initialText?: string;
  // «coach» — личная переписка спортсмена и тренера, «club» — общие комментарии группы
  channel?: "coach" | "club";
};

export function WorkoutComments({ workoutId, viewer, onCountChange, collapsed = false, emptyLabel = "Ответить", hint, initialText, channel = "club" }: WorkoutCommentsProps) {
  const [composerOpen, setComposerOpen] = useState(!collapsed || Boolean(initialText));
  const showToast = useToast();
  const base = viewer === "trainer" ? "/api/trainer" : "/api/athlete";
  const [comments, setComments] = useState<WorkoutCommentItem[] | null>(null);
  const [text, setText] = useState(initialText ?? "");
  const pending = useRef(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useTelegramDraft(Boolean(text.trim()));
  const [sending, setSending] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    setComments(null);
    api<{ comments: WorkoutCommentItem[] }>(`${base}/workouts/${workoutId}/comments?channel=${channel}`)
      .then((data) => {
        if (!cancelled) {
          setComments(data.comments);
          onCountChange?.(data.comments.length);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFailed(true);
        }
      });
    return () => {
      cancelled = true;
    };
    // onCountChange намеренно вне зависимостей: перезагружаем только по тренировке
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, workoutId, channel, attempt]);

  async function send() {
    const body = text.trim();
    if (!body || comments === null || pending.current) {
      return;
    }
    pending.current = true;
    setSending(true);
    try {
      const res = await api<{ ok: true; comments: WorkoutCommentItem[] }>(
        `${base}/workouts/${workoutId}/comments`,
        { method: "POST", body: JSON.stringify({ body, channel }) }
      );
      setComments(res.comments);
      onCountChange?.(res.comments.length);
      setText("");
      if (collapsed) setComposerOpen(false);
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : "Не удалось отправить комментарий");
    } finally {
      pending.current = false;
      setSending(false);
    }
  }

  async function remove(commentId: number) {
    if (!window.confirm("Удалить комментарий?")) {
      return;
    }
    try {
      await api(`${base}/comments/${commentId}`, { method: "DELETE" });
      setComments((prev) => {
        const next = (prev ?? []).filter((c) => c.id !== commentId);
        onCountChange?.(next.length);
        return next;
      });
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : "Не удалось удалить комментарий");
    }
  }

  return (
    <div className="wc">
      {failed ? (
        <button type="button" className="ds-btn" onClick={() => setAttempt((n) => n + 1)}>
          Не удалось загрузить комментарии. Повторить
        </button>
      ) : comments === null ? (
        collapsed ? null : <div className="muted wc-loading">Загрузка комментариев…</div>
      ) : comments.length === 0 ? (
        collapsed ? null : <div className="muted wc-empty">Пока нет комментариев — будь первым.</div>
      ) : (
        <div className="wc-list">
          {comments.map((comment) => (
            <div className="wc-item" key={comment.id}>
              <UserAvatar
                fullName={comment.author_name}
                avatarUrl={comment.author_avatar_url}
                className="wc-avatar"
              />
              <div className="wc-body">
                <div className="wc-head">
                  <b>{comment.author_name}</b>
                  {comment.author_is_trainer ? <span className="wc-role">тренер</span> : null}
                  <span className="wc-ago">{formatAgo(comment.created_at)}</span>
                  {comment.can_delete ? (
                    <button
                      type="button"
                      className="wc-delete"
                      aria-label="Удалить комментарий"
                      onClick={() => remove(comment.id)}
                    >
                      Удалить
                    </button>
                  ) : null}
                </div>
                <p>{comment.body}</p>
              </div>
            </div>
          ))}
        </div>
      )}
      {!composerOpen ? (
        <button type="button" className="ds-btn ds-btn-3 wc-reply" onClick={() => setComposerOpen(true)}>
          {comments && comments.length ? "Ответить" : emptyLabel}
        </button>
      ) : null}
      {hint ? <span className="wc-hint">{hint}</span> : null}
      {composerOpen ? (
      <div className="wc-compose">
        <textarea
          readOnly={sending}
          value={text}
          rows={1}
          maxLength={1000}
          placeholder="Написать комментарий…"
          autoFocus={collapsed}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send();
            }
          }}
        />
        <button
          type="button"
          className="primary-button wc-send"
          disabled={comments === null || sending || !text.trim()}
          onClick={() => void send()}
        >
          {sending ? "…" : "Отправить"}
        </button>
      </div>
      ) : null}
    </div>
  );
}
