import { FormEvent, Fragment, useEffect, useState } from "react";

import { api } from "../api";
import { AdminYearHistoryCard } from "../components/AdminYearHistoryCard";
import { useToast } from "../components/ToastProvider";
import { useApi } from "../hooks/useApi";
const clubDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Yekaterinburg" });

type AdminTab = "users" | "sync" | "telegram" | "diagnostics";

const ADMIN_TABS: Array<{ key: AdminTab; label: string }> = [
  { key: "users", label: "Пользователи" },
  { key: "sync", label: "Синхронизация" },
  { key: "telegram", label: "Telegram" },
  { key: "diagnostics", label: "Диагностика" }
];

type AdminUser = {
  id: number;
  username: string;
  full_name: string;
  role: string;
  coach_id: number | null;
  coach_name: string | null;
  icu_athlete_id: string | null;
  intervals_last_synced_at: string | null;
  intervals_last_sync_error: string | null;
  intervals_has_account: boolean;
  telegram_username: string | null;
  telegram_linked: boolean;
};

type Trainer = {
  id: number;
  full_name: string;
};

type TrainerTelegramSettings = {
  id: number;
  full_name: string;
  telegram_chat_id: string | null;
  telegram_notifications_enabled: boolean;
  pending_jobs: number;
  sent_jobs: number;
};

type StravaEvent = {
  id: string;
  timestamp: string;
  source: "webhook" | "cron" | "system";
  level: "info" | "warn" | "error";
  message: string;
  details?: Record<string, unknown>;
};

type FitnessSummaryRow = {
  athlete_id: number;
  athlete_name: string;
  week_start: string;
  runs: number;
  score_runs: number;
  estimated_hrmax: number | null;
  week_best_score: number | null;
  aerobic_avg_score: number | null;
  fitness_index: number | null;
};

type WeeklyPreviewItem = {
  athleteUserId: number;
  athleteName: string;
  workoutCount: number;
  totalDistanceMeters: number;
  totalMovingTimeSeconds: number;
  totalElevationGain: number;
  averageSpeed: number | null;
  averageHeartrate: number | null;
  zonePercentages: Array<{ label: string; percent: number }> | null;
};

type WeeklyPreviewState = {
  weekStart: string;
  skipped: number;
  trainerHasChatId: boolean;
  reports: WeeklyPreviewItem[];
};

type MonthlyPreviewState = {
  monthStart: string;
  skipped: number;
  trainerHasChatId: boolean;
  reports: WeeklyPreviewItem[];
};

function syncFailure(message: string) {
  if (/status=(401|403)\b/.test(message)) return "Intervals.icu отклонил доступ. Проверьте подключение и ключ API.";
  if (/status=429\b/.test(message)) return "Слишком много запросов к intervals.icu. Повторите позже.";
  if (/status=5\d\d\b/.test(message)) return "Сбой на стороне intervals.icu. Повторите позже.";
  return "Не удалось выполнить синхронизацию.";
}

function formatEventTime(value: string) {
  return new Date(value).toLocaleString("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZone: "Asia/Yekaterinburg"
  });
}

function formatLogLine(entry: StravaEvent) {
  const prefix = `[${formatEventTime(entry.timestamp)}] [${entry.source.toUpperCase()}] [${entry.level.toUpperCase()}]`;
  const details =
    entry.details && Object.keys(entry.details).length > 0 ? ` ${JSON.stringify(entry.details)}` : "";
  return `${prefix} ${entry.message}${details}`;
}

function getTodayDateInputValue() {
  return clubDate.format(new Date());
}

function getCurrentMonthInputValue() {
  return getTodayDateInputValue().slice(0, 7);
}

function formatDistanceKm(distanceMeters: number) {
  return `${(distanceMeters / 1000).toFixed(2)} км`;
}

function formatDuration(seconds: number) {
  const totalSeconds = Math.max(0, Math.round(seconds));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const remainingSeconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(remainingSeconds).padStart(2, "0")}`;
  }

  return `${minutes}:${String(remainingSeconds).padStart(2, "0")}`;
}

function formatPace(averageSpeed: number | null) {
  if (!averageSpeed || !Number.isFinite(averageSpeed) || averageSpeed <= 0) {
    return "—";
  }

  const totalSeconds = Math.round(1000 / averageSpeed);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}/км`;
}

function formatHeartRate(averageHeartrate: number | null) {
  if (!averageHeartrate || !Number.isFinite(averageHeartrate)) {
    return "—";
  }

  return `${Math.round(averageHeartrate)} уд/мин`;
}

function formatFitnessScore(value: number | null) {
  if (value === null || !Number.isFinite(value)) {
    return "—";
  }

  return value.toFixed(2);
}

const reportOptions = [
  ["weekly-current", "Текущая неделя"], ["weekly-previous", "Прошлая неделя"],
  ["monthly-current", "Текущий месяц"], ["monthly-previous", "Прошлый месяц"]
] as const;

type AthletePreview = {
  start: string;
  coachName: string;
  report: WeeklyPreviewItem | null;
  canSend: boolean;
  revision: string;
};

function AthleteReport({ athletes, onSent }: { athletes: AdminUser[]; onSent: () => void }) {
  const toast = useToast();
  const [id, setId] = useState("");
  const [range, setRange] = useState("weekly-current");
  const [preview, setPreview] = useState<AthletePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const athlete = athletes.find((item) => String(item.id) === id);
  const [kind, period] = range.split("-");
  const path = `/api/admin/athletes/${id}/telegram/${kind}`;
  useEffect(() => {
    setPreview(null);
    if (!athlete) setId("");
  }, [athlete?.id, athlete?.coach_id, range]);

  async function requestReport(send: boolean) {
    if (busy || !athlete?.coach_id) return;
    if (send && (!preview?.canSend || !window.confirm(
      `Отправить отчёт по спортсмену ${athlete.full_name} тренеру ${preview.coachName} за период с ${preview.start}?`
    ))) return;
    setBusy(true);
    try {
      if (send) {
        await api(path + "-send", { method: "POST", body: JSON.stringify({ period, revision: preview?.revision }) });
        toast("success", "Отчёт отправлен тренеру");
        setPreview(null);
        onSent();
      } else {
        setPreview(await api<AthletePreview>(path + "-preview", { method: "POST", body: JSON.stringify({ period }) }));
      }
    } catch (error) {
      setPreview(null);
      toast("error", error instanceof Error ? error.message : "Не удалось получить отчёт");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="admin-report">
      <div className="admin-filters">
        <label>Спортсмен
          <select value={athlete ? id : ""} onChange={(e) => setId(e.target.value)} disabled={busy}>
            <option value="">{athletes.length ? "Выберите спортсмена" : "Спортсмены не найдены"}</option>
            {athletes.map((item) => <option key={item.id} value={item.id}>{item.full_name} · @{item.username}</option>)}
          </select>
        </label>
        <label>Период
          <select value={range} onChange={(e) => setRange(e.target.value)} disabled={busy}>
            {reportOptions.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
          </select>
        </label>
        <button type="button" className="ghost-button" disabled={busy || !athlete?.coach_id} onClick={() => requestReport(false)}>
          Предпросмотр
        </button>
      </div>
      {athlete && !athlete.coach_id && <p>Спортсмену ещё не назначили тренера.</p>}
      {athlete && preview && (
        <div className="inset-card" role="status">
          <strong>{athlete.full_name} · с {preview.start.split("-").reverse().join(".")}</strong>
          <p>Получатель — тренер {preview.coachName}</p>
          {preview.report ? (
            <>
              <p>Тренировок {preview.report.workoutCount} · {formatDistanceKm(preview.report.totalDistanceMeters)} · {formatDuration(preview.report.totalMovingTimeSeconds)}</p>
              <p>Темп {formatPace(preview.report.averageSpeed)} · Пульс {formatHeartRate(preview.report.averageHeartrate)}</p>
              {preview.canSend ? (
                <button type="button" className="primary-button" disabled={busy} onClick={() => requestReport(true)}>Отправить тренеру</button>
              ) : <p className="muted">Для отправки настройте бота и чат тренера.</p>}
            </>
          ) : <p className="muted">За этот период нет тренировок.</p>}
        </div>
      )}
    </div>
  );
}

export function AdminPage() {
  const showToast = useToast();
  const usersApi = useApi<{ users: AdminUser[] }>("/api/admin/users");
  const trainersApi = useApi<{ trainers: Trainer[] }>("/api/admin/trainers");
  const eventsApi = useApi<{ events: StravaEvent[] }>("/api/admin/events?limit=80");
  const fitnessApi = useApi<{ weeks: number; rows: FitnessSummaryRow[] }>("/api/admin/fitness/summary?weeks=8");
  const telegramApi = useApi<{
    configured: boolean;
    trainers: TrainerTelegramSettings[];
  }>("/api/admin/trainers/telegram");

  const [form, setForm] = useState({
    fullName: "",
    username: "",
    password: "",
    role: "",
    coachId: ""
  });
  const [telegramDrafts, setTelegramDrafts] = useState<
    Record<number, { chatId: string; notificationsEnabled: boolean }>
  >({});
  const [savingTrainerId, setSavingTrainerId] = useState<number | null>(null);
  const [testingTrainerId, setTestingTrainerId] = useState<number | null>(null);
  const [previewingTrainerId, setPreviewingTrainerId] = useState<number | null>(null);
  const [weeklyTestingTrainerId, setWeeklyTestingTrainerId] = useState<number | null>(null);
  const [monthlyTestingTrainerId, setMonthlyTestingTrainerId] = useState<number | null>(null);
  const [weeklyWeekDates, setWeeklyWeekDates] = useState<Record<number, string>>({});
  const [monthlyMonthDates, setMonthlyMonthDates] = useState<Record<number, string>>({});
  const [weeklyPreviews, setWeeklyPreviews] = useState<Record<number, WeeklyPreviewState>>({});
  const [monthlyPreviews, setMonthlyPreviews] = useState<Record<number, MonthlyPreviewState>>({});
  const [search, setSearch] = useState("");
  const [eventDate, setEventDate] = useState("");
  const [intervalsFormUserId, setIntervalsFormUserId] = useState<number | null>(null);
  const [intervalsDrafts, setIntervalsDrafts] = useState<
    Record<number, { icuAthleteId: string; apiKey: string }>
  >({});
  const [savingIntervalsId, setSavingIntervalsId] = useState<number | null>(null);
  const [syncingIntervalsId, setSyncingIntervalsId] = useState<number | null>(null);
  const [forcingIntervalsId, setForcingIntervalsId] = useState<number | null>(null);
  const [accountDrafts, setAccountDrafts] = useState<Record<number, { email: string; password: string }>>({});
  const [savingAccountId, setSavingAccountId] = useState<number | null>(null);
  const [revealedAccounts, setRevealedAccounts] = useState<
    Record<number, { email: string; password: string } | "loading">
  >({});
  const [tab, setTab] = useState<AdminTab>("users");
  const settingsApi = useApi<{ forceIntervalMinutes: number; telegramChats: string }>("/api/admin/settings");
  const [forceIntervalDraft, setForceIntervalDraft] = useState<string>("");
  const [telegramChatsDraft, setTelegramChatsDraft] = useState<string>("");
  const [savingSettings, setSavingSettings] = useState(false);
  const [savingTgChats, setSavingTgChats] = useState(false);

  useEffect(() => {
    if (settingsApi.data) {
      setForceIntervalDraft(String(settingsApi.data.forceIntervalMinutes));
      setTelegramChatsDraft(settingsApi.data.telegramChats ?? "");
    }
  }, [settingsApi.data]);

  async function saveTelegramChats() {
    setSavingTgChats(true);
    try {
      const res = await api<{ telegramChats: string }>("/api/admin/settings/telegram-chats", {
        method: "PUT",
        body: JSON.stringify({ chats: telegramChatsDraft })
      });
      setTelegramChatsDraft(res.telegramChats);
      showToast("success", "Доступ к боту обновлён");
    } catch (err: any) {
      showToast("error", `Не удалось сохранить: ${err.message}`);
    } finally {
      setSavingTgChats(false);
    }
  }

  async function saveForceInterval() {
    const minutes = Number(forceIntervalDraft);
    if (!Number.isFinite(minutes) || minutes < 5 || minutes > 1440) {
      showToast("error", "Интервал — от 5 до 1440 минут");
      return;
    }
    setSavingSettings(true);
    try {
      const res = await api<{ forceIntervalMinutes: number }>("/api/admin/settings", {
        method: "PUT",
        body: JSON.stringify({ forceIntervalMinutes: minutes })
      });
      setForceIntervalDraft(String(res.forceIntervalMinutes));
      showToast("success", `Синхронизация COROS — раз в ${res.forceIntervalMinutes} мин`);
    } catch (err: any) {
      showToast("error", `Не удалось сохранить: ${err.message}`);
    } finally {
      setSavingSettings(false);
    }
  }

  useEffect(() => {
    const nextDrafts = Object.fromEntries(
      (telegramApi.data?.trainers ?? []).map((trainer) => [
        trainer.id,
        {
          chatId: trainer.telegram_chat_id ?? "",
          notificationsEnabled: trainer.telegram_notifications_enabled
        }
      ])
    );
    setTelegramDrafts(nextDrafts);
  }, [telegramApi.data]);

  useEffect(() => {
    setWeeklyWeekDates((current) => {
      const next = { ...current };
      for (const trainer of telegramApi.data?.trainers ?? []) {
        next[trainer.id] ||= getTodayDateInputValue();
      }
      return next;
    });
  }, [telegramApi.data]);

  useEffect(() => {
    setMonthlyMonthDates((current) => {
      const next = { ...current };
      for (const trainer of telegramApi.data?.trainers ?? []) {
        next[trainer.id] ||= getCurrentMonthInputValue();
      }
      return next;
    });
  }, [telegramApi.data]);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    const created = form.username;
    try {
      await api("/api/admin/users", {
        method: "POST",
        body: JSON.stringify({
          fullName: form.fullName,
          username: form.username,
          password: form.password,
          role: form.role,
          coachId: form.role === "athlete" && form.coachId ? Number(form.coachId) : null
        })
      });
      setForm({ fullName: "", username: "", password: "", role: "", coachId: "" });
      usersApi.refresh();
      if (form.role === "trainer") {
        trainersApi.refresh();
      }
      showToast("success", `Пользователь @${created} создан`);
    } catch (err: any) {
      showToast("error", `Не удалось создать пользователя: ${err.message}`);
    }
  }

  async function deleteUser(id: number, username: string) {
    if (!window.confirm(`Вы уверены, что хотите удалить пользователя @${username}? Это необратимо.`)) {
      return;
    }

    try {
      await api(`/api/admin/users/${id}`, { method: "DELETE" });
      usersApi.refresh();
      trainersApi.refresh();
      showToast("success", `Пользователь @${username} удалён`);
    } catch (err: any) {
      showToast("error", `Не удалось удалить пользователя: ${err.message}`);
    }
  }

  async function saveTelegramSettings(trainerId: number) {
    const draft = telegramDrafts[trainerId];
    if (!draft) {
      return;
    }

    setSavingTrainerId(trainerId);
    try {
      await api(`/api/admin/trainers/${trainerId}/telegram`, {
        method: "PUT",
        body: JSON.stringify({
          chatId: draft.chatId.trim() ? draft.chatId.trim() : null,
          notificationsEnabled: draft.notificationsEnabled
        })
      });
      telegramApi.refresh();
      showToast("success", "Настройки Telegram сохранены");
    } catch (err: any) {
      showToast("error", `Не удалось сохранить Telegram: ${err.message}`);
    } finally {
      setSavingTrainerId(null);
    }
  }

  async function sendTelegramTest(trainerId: number) {
    setTestingTrainerId(trainerId);
    try {
      await api(`/api/admin/trainers/${trainerId}/telegram/test`, {
        method: "POST"
      });
      showToast("success", "Тестовое сообщение отправлено");
    } catch (err: any) {
      showToast("error", `Ошибка тестового сообщения: ${err.message}`);
    } finally {
      setTestingTrainerId(null);
    }
  }

  async function previewWeeklyTelegramTest(trainerId: number) {
    const weekDate = weeklyWeekDates[trainerId] ?? getTodayDateInputValue();
    setPreviewingTrainerId(trainerId);
    try {
      const result = await api<{
        ok: boolean;
        weekStart: string;
        skipped: number;
        trainerHasChatId: boolean;
        reports: WeeklyPreviewItem[];
      }>(`/api/admin/trainers/${trainerId}/telegram/weekly-preview`, {
        method: "POST",
        body: JSON.stringify({ weekDate })
      });

      setWeeklyPreviews((current) => ({
        ...current,
        [trainerId]: {
          weekStart: result.weekStart,
          skipped: result.skipped,
          trainerHasChatId: result.trainerHasChatId,
          reports: result.reports
        }
      }));
    } catch (err: any) {
      showToast("error", `Не удалось построить недельный отчёт: ${err.message}`);
    } finally {
      setPreviewingTrainerId(null);
    }
  }

  async function sendWeeklyTelegramTest(trainerId: number) {
    const weekDate = weeklyWeekDates[trainerId] ?? getTodayDateInputValue();
    setWeeklyTestingTrainerId(trainerId);
    try {
      const result = await api<{
        ok: boolean;
        weekStart: string;
        sent: number;
        skipped: number;
      }>(`/api/admin/trainers/${trainerId}/telegram/weekly-test`, {
        method: "POST",
        body: JSON.stringify({ weekDate })
      });
      showToast(
        "success",
        `Недельный отчёт отправлен: ${result.sent}, пропущено без тренировок: ${result.skipped}`
      );
      eventsApi.refresh();
      telegramApi.refresh();
    } catch (err: any) {
      showToast("error", `Не удалось отправить недельный отчёт: ${err.message}`);
    } finally {
      setWeeklyTestingTrainerId(null);
    }
  }

  async function previewMonthlyTelegramTest(trainerId: number) {
    const monthDate = monthlyMonthDates[trainerId] ?? getCurrentMonthInputValue();
    setPreviewingTrainerId(trainerId);
    try {
      const result = await api<{
        ok: boolean;
        monthStart: string;
        skipped: number;
        trainerHasChatId: boolean;
        reports: WeeklyPreviewItem[];
      }>(`/api/admin/trainers/${trainerId}/telegram/monthly-preview`, {
        method: "POST",
        body: JSON.stringify({ monthDate })
      });

      setMonthlyPreviews((current) => ({
        ...current,
        [trainerId]: {
          monthStart: result.monthStart,
          skipped: result.skipped,
          trainerHasChatId: result.trainerHasChatId,
          reports: result.reports
        }
      }));
    } catch (err: any) {
      showToast("error", `Не удалось построить месячный отчёт: ${err.message}`);
    } finally {
      setPreviewingTrainerId(null);
    }
  }

  async function sendMonthlyTelegramTest(trainerId: number) {
    const monthDate = monthlyMonthDates[trainerId] ?? getCurrentMonthInputValue();
    setMonthlyTestingTrainerId(trainerId);
    try {
      const result = await api<{
        ok: boolean;
        monthStart: string;
        sent: number;
        skipped: number;
      }>(`/api/admin/trainers/${trainerId}/telegram/monthly-test`, {
        method: "POST",
        body: JSON.stringify({ monthDate })
      });
      showToast(
        "success",
        `Месячный отчёт отправлен: ${result.sent}, пропущено без тренировок: ${result.skipped}`
      );
      eventsApi.refresh();
      telegramApi.refresh();
    } catch (err: any) {
      showToast("error", `Не удалось отправить месячный отчёт: ${err.message}`);
    } finally {
      setMonthlyTestingTrainerId(null);
    }
  }

  async function saveIntervalsConnection(userId: number) {
    const draft = intervalsDrafts[userId];
    if (!draft?.icuAthleteId.trim() || !draft?.apiKey.trim()) {
      showToast("error", "Заполните Athlete ID и API key из intervals.icu");
      return;
    }

    setSavingIntervalsId(userId);
    try {
      const result = await api<{ ok: boolean; icuAthleteId: string; athleteName: string | null }>(
        `/api/admin/athletes/${userId}/intervals`,
        {
          method: "PUT",
          body: JSON.stringify({
            icuAthleteId: draft.icuAthleteId.trim(),
            apiKey: draft.apiKey.trim()
          })
        }
      );
      showToast(
        "success",
        `intervals.icu подключён (${result.icuAthleteId}${
          result.athleteName ? ` · ${result.athleteName}` : ""
        }). Первая синхронизация подтянет 90 дней.`
      );
      setIntervalsFormUserId(null);
      setIntervalsDrafts((current) => ({ ...current, [userId]: { icuAthleteId: "", apiKey: "" } }));
      usersApi.refresh();
    } catch (err: any) {
      showToast("error", `Не удалось подключить intervals.icu: ${err.message}`);
    } finally {
      setSavingIntervalsId(null);
    }
  }

  async function disconnectIntervals(userId: number, username: string) {
    if (!window.confirm(`Отключить intervals.icu у @${username}? Тренировки останутся в базе.`)) {
      return;
    }
    try {
      await api(`/api/admin/athletes/${userId}/intervals`, { method: "DELETE" });
      usersApi.refresh();
      showToast("success", `intervals.icu отключён у @${username}`);
    } catch (err: any) {
      showToast("error", `Не удалось отключить intervals.icu: ${err.message}`);
    }
  }

  async function syncIntervalsNow(userId: number) {
    setSyncingIntervalsId(userId);
    try {
      const result = await api<{ synced: boolean; imported?: number }>(
        `/api/admin/athletes/${userId}/intervals/sync`,
        { method: "POST" }
      );
      if (result.synced) {
        showToast("success", `Синхронизация завершена: импортировано тренировок — ${result.imported}`);
      } else {
        showToast("info", "Синхронизация уже выполняется");
      }
      usersApi.refresh();
      eventsApi.refresh();
    } catch (err: any) {
      usersApi.refresh();
      eventsApi.refresh();
      showToast("error", `Ошибка синхронизации: ${err.message}`);
    } finally {
      setSyncingIntervalsId(null);
    }
  }

  async function saveIntervalsAccount(userId: number) {
    const draft = accountDrafts[userId];
    if (!draft?.email.trim() || !draft?.password.trim()) {
      showToast("error", "Заполните email и пароль от intervals.icu");
      return;
    }
    setSavingAccountId(userId);
    try {
      await api(`/api/admin/athletes/${userId}/intervals/account`, {
        method: "PUT",
        body: JSON.stringify({ email: draft.email.trim(), password: draft.password })
      });
      showToast("success", "Логин-пароль intervals.icu сохранён — доступен форс-синк");
      setAccountDrafts((current) => ({ ...current, [userId]: { email: draft.email.trim(), password: "" } }));
      setRevealedAccounts((current) => {
        const next = { ...current };
        delete next[userId];
        return next;
      });
      usersApi.refresh();
    } catch (err: any) {
      showToast("error", `Не удалось сохранить: ${err.message}`);
    } finally {
      setSavingAccountId(null);
    }
  }

  async function toggleIntervalsAccountReveal(userId: number) {
    if (revealedAccounts[userId]) {
      setRevealedAccounts((current) => {
        const next = { ...current };
        delete next[userId];
        return next;
      });
      return;
    }
    setRevealedAccounts((current) => ({ ...current, [userId]: "loading" }));
    try {
      const result = await api<{ email: string; password: string }>(
        `/api/admin/athletes/${userId}/intervals/account`
      );
      setRevealedAccounts((current) => ({ ...current, [userId]: result }));
    } catch (err: any) {
      setRevealedAccounts((current) => {
        const next = { ...current };
        delete next[userId];
        return next;
      });
      showToast("error", `Не удалось показать логин-пароль: ${err.message}`);
    }
  }

  async function forceIntervalsSync(userId: number) {
    setForcingIntervalsId(userId);
    try {
      const result = await api<{ synced?: boolean; imported?: number }>(
        `/api/admin/athletes/${userId}/intervals/force-sync`,
        { method: "POST" }
      );
      showToast(
        "success",
        `Форс-синк: intervals.icu обновлён, импортировано тренировок — ${result.imported ?? 0}`
      );
      usersApi.refresh();
      eventsApi.refresh();
    } catch (err: any) {
      showToast("error", `Ошибка форс-синка: ${err.message}`);
    } finally {
      setForcingIntervalsId(null);
    }
  }

  const allUsers = usersApi.data?.users ?? [];
  const query = search.trim().toLowerCase().replace(/^@/, "");
  const users = allUsers.filter((u) =>
    [u.full_name, u.username, u.icu_athlete_id].some((value) => value?.toLowerCase().includes(query))
    || String(u.id) === query
  );
  const matches = new Set(users.map((u) => u.id));
  const searchField = (
    <input type="search" aria-label="Поиск по имени или логину" placeholder="Имя, логин или ID"
      value={search} onChange={(e) => setSearch(e.target.value)} />
  );
  const trainers = trainersApi.data?.trainers ?? [];
  const events = (eventsApi.data?.events ?? []).filter((event) => {
    if (eventDate && clubDate.format(new Date(event.timestamp)) !== eventDate) return false;
    return !query || matches.has(Number(event.details?.userId ?? event.details?.athleteUserId))
      || event.message.toLowerCase().includes(query);
  });
  const fitnessRows = (fitnessApi.data?.rows ?? []).filter(
    (row) => (row.runs > 0 || row.fitness_index != null) && (!query || matches.has(row.athlete_id))
  );
  const telegramTrainers = telegramApi.data?.trainers ?? [];
  const logText = events.map(formatLogLine).join("\n");
  const athletes = users.filter((user) => user.role === "athlete");

  const roleLabel = (role: string) =>
    role === "admin" ? "Админ" : role === "trainer" ? "Тренер" : "Спортсмен";

  return (
    <div className="page-stack admin-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">Администрирование</h1>
          <p className="page-subtitle">Учётные записи, синхронизация с часами и Telegram</p>
        </div>
      </div>
      <div className="segmented admin-segmented" role="tablist" aria-label="Разделы администрирования">
        {ADMIN_TABS.map((adminTab) => (
          <button
            key={adminTab.key}
            type="button"
            role="tab"
            aria-selected={tab === adminTab.key}
            className={tab === adminTab.key ? "segmented-item is-active" : "segmented-item"}
            onClick={() => setTab(adminTab.key)}
          >
            {adminTab.label}
          </button>
        ))}
      </div>

      {tab === "users" ? (
      <div className="grid two-columns">
        <section className="card">
          <h2>Создать учетку</h2>
          <form className="form" onSubmit={onSubmit}>
            <label>
              Имя
              <input
                required
                value={form.fullName}
                onChange={(event) => setForm({ ...form, fullName: event.target.value })}
              />
            </label>
            <label>
              Логин
              <input
                required
                value={form.username}
                onChange={(event) => setForm({ ...form, username: event.target.value })}
              />
            </label>
            <label>
              Пароль
              <input
                required
                type="password" autoComplete="new-password"
                value={form.password}
                onChange={(event) => setForm({ ...form, password: event.target.value })}
              />
            </label>
            <label>
              Роль
              <select
                required
                value={form.role}
                onChange={(event) => setForm({ ...form, role: event.target.value, coachId: "" })}
              >
                <option value="" disabled>Выберите роль</option>
                <option value="trainer">Тренер</option>
                <option value="athlete">Спортсмен</option>
              </select>
            </label>
            {form.role === "athlete" ? (
              <label>
                Тренер
                <select
                  value={form.coachId}
                  onChange={(event) => setForm({ ...form, coachId: event.target.value })}
                >
                  <option value="">Выбери тренера</option>
                  {trainers.map((trainer) => (
                    <option key={trainer.id} value={trainer.id}>
                      {trainer.full_name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <button className="primary-button">Создать</button>
          </form>
        </section>

        <section className={usersApi.loading ? "card skeleton-card" : "card"}>
          <h2>Пользователи {usersApi.loading ? "(Загрузка...)" : ""}</h2>
          {usersApi.error ? (
            <p className="muted" style={{ color: "var(--danger)" }}>
              {usersApi.error}
            </p>
          ) : null}
          {searchField}
          {query && !users.length && <p className="muted">Пользователи не найдены.</p>}
          <div className="list">
            {users.map((user) => (
              <div className="list-row" key={user.id}>
                <div>
                  <strong>{user.full_name}</strong>
                  <div className="muted admin-user-meta">
                    <span>@{user.username}</span>
                    <span className={`role-chip role-${user.role}`}>{roleLabel(user.role)}</span>
                    {user.coach_name ? <span>тренер: {user.coach_name}</span> : null}
                  </div>
                  <TelegramLoginField user={user} onSaved={usersApi.refresh} />
                </div>
                <div className="align-right">
                  {user.role !== "admin" ? (
                    <button
                      type="button"
                      className="ghost-button compact-button"
                      style={{ color: "var(--danger)" }}
                      onClick={() => deleteUser(user.id, user.username)}
                    >
                      Удалить
                    </button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>
      ) : null}

      {tab === "sync" ? (
      <>
      <AdminYearHistoryCard athletes={athletes} />
      <section className="card admin-settings-card">
        <div>
          <h2>Принудительная синхронизация COROS</h2>
          <p className="muted">
            Как часто сервер сам логинится в intervals.icu и форсит подтяжку из COROS для атлетов
            с сохранённым логином-паролем. Меньше интервал — свежее данные, больше запросов.
          </p>
        </div>
        <div className="admin-settings-row">
          <label className="admin-telegram-field" style={{ marginBottom: 0 }}>
            Раз в (минут)
            <input
              type="number"
              min={5}
              max={1440}
              value={forceIntervalDraft}
              onChange={(event) => setForceIntervalDraft(event.target.value)}
            />
          </label>
          <button
            type="button"
            className="primary-button compact-button"
            disabled={savingSettings}
            onClick={saveForceInterval}
          >
            {savingSettings ? "Сохраняю..." : "Сохранить"}
          </button>
        </div>

        <div>
          <p className="muted" style={{ marginBottom: 8 }}>
            Telegram-чаты с доступом к кнопке «Форсировать всех» (chat_id через запятую). Свой узнай
            командой <code>/id</code> боту.
          </p>
          <div className="admin-settings-row">
            <label className="admin-telegram-field" style={{ marginBottom: 0, flex: 1, minWidth: 220 }}>
              Chat_id
              <input
                value={telegramChatsDraft}
                placeholder="напр. 123456789, -100987654321"
                onChange={(event) => setTelegramChatsDraft(event.target.value)}
              />
            </label>
            <button
              type="button"
              className="ghost-button compact-button"
              disabled={savingTgChats}
              onClick={saveTelegramChats}
            >
              {savingTgChats ? "Сохраняю..." : "Сохранить доступ"}
            </button>
          </div>
        </div>
      </section>

      <section className="card">
        <div className="section-header">
          <div>
            <h2>Синхронизация intervals.icu</h2>
            <p className="muted">
              Сначала показаны ошибки. Время Екатеринбурга.
            </p>
          </div>
          <button type="button" className="ghost-button" onClick={usersApi.refresh}>
            Обновить
          </button>
        </div>
        {searchField}
        <div className="list">
          {[...athletes].sort((a, b) => Number(!!b.intervals_last_sync_error) - Number(!!a.intervals_last_sync_error)).map((user) => {
            const intervalsDraft = intervalsDrafts[user.id] ?? { icuAthleteId: "", apiKey: "" };
            const revealedAccount = revealedAccounts[user.id];
            const isIntervalsFormOpen = intervalsFormUserId === user.id;
            const chip = !user.icu_athlete_id
              ? { cls: "sync-chip", text: "не подключено" }
              : user.intervals_last_sync_error
                ? { cls: "sync-chip is-error", text: "ошибка" }
                : user.intervals_last_synced_at
                  ? { cls: "sync-chip is-ok", text: `синхр. ${formatEventTime(user.intervals_last_synced_at)}` }
                  : { cls: "sync-chip is-wait", text: "ждёт первой синхронизации" };
            return (
              <Fragment key={user.id}>
                <div className="list-row admin-sync-row">
                  <div>
                    <strong>{user.full_name}</strong>
                    <div className="muted admin-user-meta">
                      <span>@{user.username}</span>
                      <span className={chip.cls}>{chip.text}</span>
                      {user.icu_athlete_id ? <span>{user.icu_athlete_id}</span> : null}
                    </div>
                    {user.intervals_last_sync_error && (
                      <div className="admin-sync-error">
                        <div className="muted">{user.intervals_last_synced_at
                          ? "Последняя успешная синхронизация " + formatEventTime(user.intervals_last_synced_at)
                          : "Успешных синхронизаций ещё не было"}</div>
                        <div className="error-box">{syncFailure(user.intervals_last_sync_error)}</div>
                        <details><summary>Подробности ошибки</summary>{user.intervals_last_sync_error}</details>
                      </div>
                    )}
                  </div>
                  <div className="align-right admin-sync-actions">
                    {user.icu_athlete_id && user.intervals_has_account ? (
                      <button
                        type="button"
                        className="primary-button compact-button"
                        disabled={forcingIntervalsId === user.id}
                        title="Логин на intervals.icu + activities-sync → подтягивает свежее из COROS"
                        onClick={() => forceIntervalsSync(user.id)}
                      >
                        {forcingIntervalsId === user.id ? "Форсирую..." : "Форсировать"}
                      </button>
                    ) : null}
                    {user.icu_athlete_id ? (
                      <button
                        type="button"
                        className="ghost-button compact-button"
                        disabled={syncingIntervalsId === user.id}
                        onClick={() => syncIntervalsNow(user.id)}
                      >
                        {syncingIntervalsId === user.id ? "Синхронизирую…" : user.intervals_last_sync_error ? "Повторить" : "Синхронизировать"}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="ghost-button compact-button"
                      aria-expanded={isIntervalsFormOpen}
                      onClick={() => setIntervalsFormUserId(isIntervalsFormOpen ? null : user.id)}
                    >
                      {user.icu_athlete_id ? "Изменить" : "Подключить"}
                    </button>
                  </div>
                </div>
                {isIntervalsFormOpen ? (
                  <div className="intervals-panel">
                    <div className="intervals-panel-fields">
                      <label className="admin-telegram-field">
                        Athlete ID
                        <input
                          placeholder="i123456"
                          value={intervalsDraft.icuAthleteId}
                          onChange={(event) =>
                            setIntervalsDrafts((current) => ({
                              ...current,
                              [user.id]: { ...intervalsDraft, icuAthleteId: event.target.value }
                            }))
                          }
                        />
                      </label>
                      <label className="admin-telegram-field">
                        API key
                        <input
                          placeholder="ключ из Settings → Developer"
                          value={intervalsDraft.apiKey}
                          onChange={(event) =>
                            setIntervalsDrafts((current) => ({
                              ...current,
                              [user.id]: { ...intervalsDraft, apiKey: event.target.value }
                            }))
                          }
                        />
                      </label>
                    </div>
                    <div className="admin-telegram-actions">
                      <button
                        type="button"
                        className="primary-button compact-button"
                        onClick={() => saveIntervalsConnection(user.id)}
                        disabled={savingIntervalsId === user.id}
                      >
                        {savingIntervalsId === user.id ? "Проверяю ключ..." : "Сохранить и проверить"}
                      </button>
                      {user.icu_athlete_id ? (
                        <button
                          type="button"
                          className="ghost-button compact-button"
                          style={{ color: "var(--danger)" }}
                          onClick={() => disconnectIntervals(user.id, user.username)}
                        >
                          Отключить
                        </button>
                      ) : null}
                    </div>
                    <div className="muted">
                      Спортсмен берёт ключ в intervals.icu: Settings → Developer → API key. Athlete ID
                      виден в адресе профиля (например, i123456).
                    </div>

                    <div className="intervals-account-block">
                      <div className="muted">
                        Логин-пароль от аккаунта intervals.icu — для кнопки «Форсировать» (логинится и
                        дёргает подтяжку из COROS, как заход на сайт). Хранится зашифрованным.
                        {user.intervals_has_account ? " Сейчас: сохранён." : " Сейчас: не сохранён."}
                      </div>
                      {user.intervals_has_account ? (
                        <label className="admin-telegram-toggle">
                          <input
                            type="checkbox"
                            checked={Boolean(revealedAccount)}
                            onChange={() => toggleIntervalsAccountReveal(user.id)}
                          />
                          <span>Показать сохранённые логин и пароль</span>
                        </label>
                      ) : null}
                      {revealedAccount === "loading" ? <div className="muted">Загружаю...</div> : null}
                      {revealedAccount && revealedAccount !== "loading" ? (
                        <div className="intervals-account-reveal">
                          <div>
                            <span className="muted">Логин</span>
                            <code>{revealedAccount.email}</code>
                          </div>
                          <div>
                            <span className="muted">Пароль</span>
                            <code>{revealedAccount.password}</code>
                          </div>
                        </div>
                      ) : null}
                      <div className="intervals-panel-fields">
                        <label className="admin-telegram-field">
                          Email intervals.icu
                          <input
                            type="email"
                            placeholder="athlete@example.com"
                            value={accountDrafts[user.id]?.email ?? ""}
                            onChange={(event) =>
                              setAccountDrafts((current) => ({
                                ...current,
                                [user.id]: { email: event.target.value, password: current[user.id]?.password ?? "" }
                              }))
                            }
                          />
                        </label>
                        <label className="admin-telegram-field">
                          Пароль
                          <input
                            type="password"
                            placeholder="пароль от intervals.icu"
                            value={accountDrafts[user.id]?.password ?? ""}
                            onChange={(event) =>
                              setAccountDrafts((current) => ({
                                ...current,
                                [user.id]: { email: current[user.id]?.email ?? "", password: event.target.value }
                              }))
                            }
                          />
                        </label>
                      </div>
                      <div className="admin-telegram-actions">
                        <button
                          type="button"
                          className="ghost-button compact-button"
                          disabled={savingAccountId === user.id}
                          onClick={() => saveIntervalsAccount(user.id)}
                        >
                          {savingAccountId === user.id ? "Сохраняю..." : "Сохранить логин-пароль"}
                        </button>
                      </div>
                    </div>
                  </div>
                ) : null}
              </Fragment>
            );
          })}
          {athletes.length === 0 ? <div className="muted">{query ? "Спортсмены не найдены." : "Пока нет спортсменов."}</div> : null}
        </div>
      </section>
      </>
      ) : null}

      {tab === "diagnostics" ? (
      <>
      <section className="card">
        <div className="section-header">
          <div>
            <h2>Журнал событий</h2>
            <p className="muted">
              Поиск среди 80 последних событий. Время Екатеринбурга.
            </p>
          </div>
          <button type="button" className="ghost-button" onClick={eventsApi.refresh}>
            Обновить
          </button>
        </div>

        <div className="admin-filters">
          {searchField}
          <label>Дата события<input type="date" value={eventDate} onChange={(e) => setEventDate(e.target.value)} /></label>
        </div>
        <div className="admin-log-card">
          {eventsApi.loading ? <div className="muted">Загрузка логов...</div> : null}
          {eventsApi.error ? <div className="error-box">{eventsApi.error}</div> : null}
          {!eventsApi.loading && !eventsApi.error && events.length === 0 ? (
            <div className="muted">Событий по запросу нет.</div>
          ) : null}
          {!eventsApi.loading && !eventsApi.error && events.length > 0 ? (
            <textarea aria-label="Журнал событий" className="admin-log-output" value={logText} readOnly spellCheck={false} />
          ) : null}
        </div>
      </section>

      <section className="card">
        <div className="section-header">
          <div>
            <h2>Индекс формы</h2>
            <p className="muted">
              Оценка беговой формы по неделям. В расчёт попадают только пробежки с надёжным GPS и
              пульсом — если таких нет, у недели не будет оценки. Это внутренняя метрика, не VO2max.
            </p>
          </div>
          <button type="button" className="ghost-button" onClick={fitnessApi.refresh}>
            Обновить
          </button>
        </div>

        {fitnessApi.loading ? <div className="muted">Загрузка сводки...</div> : null}
        {fitnessApi.error ? <div className="error-box">{fitnessApi.error}</div> : null}
        {!fitnessApi.loading && !fitnessApi.error ? (
          <div className="list">
            {fitnessRows.map((row) => (
              <div key={`${row.athlete_id}-${row.week_start}`} className="list-row">
                <div>
                  <strong>{row.athlete_name}</strong>
                  <div className="muted">
                    Неделя с {new Date(row.week_start).toLocaleDateString("ru-RU")} · пробежек: {row.runs} · в расчёте: {row.score_runs}
                    {row.estimated_hrmax ? ` · оценка макс. пульса: ${Math.round(row.estimated_hrmax)}` : ""}
                  </div>
                </div>
                <div className="align-right">
                  {row.fitness_index != null ? (
                    <>
                      <div>
                        Форма: <strong>{formatFitnessScore(row.fitness_index)}</strong>
                      </div>
                      <div className="muted">
                        лучшая за неделю {formatFitnessScore(row.week_best_score)} · аэробная{" "}
                        {formatFitnessScore(row.aerobic_avg_score)}
                      </div>
                    </>
                  ) : (
                    <div className="muted">нет данных для расчёта</div>
                  )}
                </div>
              </div>
            ))}
            {fitnessRows.length === 0 ? (
              <div className="muted">
                Пока нет недель с пробежками — оценки появятся после синхронизации тренировок из
                intervals.icu.
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      </>
      ) : null}

      {tab === "telegram" ? (
      <>
      <section className="card">
        <div className="section-header">
          <div>
            <h2>Отчёты по спортсменам</h2>
            <p className="muted">Сначала проверьте отчёт и тренера. Предпросмотр ничего не отправляет.</p>
          </div>
        </div>
        {searchField}
        <AthleteReport athletes={athletes} onSent={eventsApi.refresh} />
      </section>

      <section className="card">
        <div className="section-header">
          <div>
            <h2>Telegram тренеров</h2>
            <p className="muted">
              Здесь можно задать chat id, включить уведомления, проверить обычный тест и посмотреть
              превью недельного отчета перед отправкой.
            </p>
          </div>
          <button type="button" className="ghost-button" onClick={telegramApi.refresh}>
            Обновить
          </button>
        </div>

        {telegramApi.data && !telegramApi.data.configured ? (
          <div className="admin-telegram-hint">
            Telegram bot не настроен на сервере. Добавь <code>TELEGRAM_BOT_TOKEN</code> в окружение,
            чтобы включить отправку.
          </div>
        ) : null}

        {telegramApi.error ? <div className="error-box">{telegramApi.error}</div> : null}

        <div className="admin-telegram-list">
          {telegramTrainers.map((trainer) => {
            const draft = telegramDrafts[trainer.id] ?? {
              chatId: trainer.telegram_chat_id ?? "",
              notificationsEnabled: trainer.telegram_notifications_enabled
            };
            const weeklyPreview = weeklyPreviews[trainer.id];
            const monthlyPreview = monthlyPreviews[trainer.id];

            return (
              <div key={trainer.id} className="admin-telegram-row inset-card">
                <div className="admin-telegram-topline">
                  <div>
                    <strong>{trainer.full_name}</strong>
                    <div className="muted">
                      {trainer.telegram_chat_id ? "Chat ID задан" : "Chat ID не задан"} · в очереди:{" "}
                      {trainer.pending_jobs} · отправлено: {trainer.sent_jobs}
                    </div>
                  </div>

                  <label className="admin-telegram-toggle">
                    <input
                      type="checkbox"
                      checked={draft.notificationsEnabled}
                      onChange={(event) =>
                        setTelegramDrafts((current) => ({
                          ...current,
                          [trainer.id]: {
                            ...draft,
                            notificationsEnabled: event.target.checked
                          }
                        }))
                      }
                    />
                    <span>Уведомления включены</span>
                  </label>
                </div>

                <label className="admin-telegram-field">
                  Telegram chat ID
                  <input
                    value={draft.chatId}
                    placeholder="Например: 123456789"
                    onChange={(event) =>
                      setTelegramDrafts((current) => ({
                        ...current,
                        [trainer.id]: {
                          ...draft,
                          chatId: event.target.value
                        }
                      }))
                    }
                  />
                </label>

                <div className="admin-telegram-actions">
                  <button
                    type="button"
                    className="primary-button"
                    onClick={() => saveTelegramSettings(trainer.id)}
                    disabled={savingTrainerId === trainer.id}
                  >
                    {savingTrainerId === trainer.id ? "Сохраняю..." : "Сохранить"}
                  </button>
                  <button
                    type="button"
                    className="ghost-button"
                    onClick={() => sendTelegramTest(trainer.id)}
                    disabled={testingTrainerId === trainer.id || !draft.chatId.trim()}
                  >
                    {testingTrainerId === trainer.id ? "Отправляю..." : "Тест"}
                  </button>
                </div>

                <div className="admin-telegram-actions">
                  <label className="admin-telegram-field" style={{ marginBottom: 0 }}>
                    Дата недели
                    <input
                      type="date"
                      value={weeklyWeekDates[trainer.id] ?? getTodayDateInputValue()}
                      onChange={(event) =>
                        setWeeklyWeekDates((current) => ({
                          ...current,
                          [trainer.id]: event.target.value
                        }))
                      }
                    />
                  </label>
                  <button
                    type="button"
                    className="ghost-button"
                    onClick={() => previewWeeklyTelegramTest(trainer.id)}
                    disabled={previewingTrainerId === trainer.id}
                  >
                    {previewingTrainerId === trainer.id ? "Готовлю превью..." : "Превью недели"}
                  </button>
                  <button
                    type="button"
                    className="ghost-button"
                    onClick={() => sendWeeklyTelegramTest(trainer.id)}
                    disabled={weeklyTestingTrainerId === trainer.id || !draft.chatId.trim()}
                  >
                    {weeklyTestingTrainerId === trainer.id ? "Отправляю..." : "Тест недели"}
                  </button>
                </div>

                {weeklyPreview ? (
                  <div className="admin-log-card">
                    <div className="muted" style={{ marginBottom: 12 }}>
                      Неделя: {weeklyPreview.weekStart} · отчетов: {weeklyPreview.reports.length} ·
                      пропущено без тренировок: {weeklyPreview.skipped}
                      {!weeklyPreview.trainerHasChatId ? " · chat id не задан" : ""}
                    </div>
                    {weeklyPreview.reports.length === 0 ? (
                      <div className="muted">Для выбранной недели нет спортсменов с тренировками.</div>
                    ) : (
                      <div className="list">
                        {weeklyPreview.reports.map((report) => (
                          <div key={report.athleteUserId} className="list-row">
                            <div>
                              <strong>{report.athleteName}</strong>
                              <div className="muted">
                                Тренировок: {report.workoutCount} · Объем:{" "}
                                {formatDistanceKm(report.totalDistanceMeters)} · Время:{" "}
                                {formatDuration(report.totalMovingTimeSeconds)} · Набор:{" "}
                                {Math.round(report.totalElevationGain)} м
                              </div>
                              <div className="muted">
                                Темп: {formatPace(report.averageSpeed)} · Пульс:{" "}
                                {formatHeartRate(report.averageHeartrate)}
                              </div>
                              <div className="muted">
                                {Array.isArray(report.zonePercentages)
                                  ? "Зоны: " + report.zonePercentages.map(z => `${z.label} ${z.percent}%`).join(" · ")
                                  : "Недостаточно данных пульса"}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ) : null}

                <div className="admin-telegram-actions">
                  <label className="admin-telegram-field" style={{ marginBottom: 0 }}>
                    Месяц отчета
                    <input
                      type="month"
                      value={monthlyMonthDates[trainer.id] ?? getCurrentMonthInputValue()}
                      onChange={(event) =>
                        setMonthlyMonthDates((current) => ({
                          ...current,
                          [trainer.id]: event.target.value
                        }))
                      }
                    />
                  </label>
                  <button
                    type="button"
                    className="ghost-button"
                    onClick={() => previewMonthlyTelegramTest(trainer.id)}
                    disabled={previewingTrainerId === trainer.id}
                  >
                    {previewingTrainerId === trainer.id ? "Готовлю превью..." : "Превью месяца"}
                  </button>
                  <button
                    type="button"
                    className="ghost-button"
                    onClick={() => sendMonthlyTelegramTest(trainer.id)}
                    disabled={monthlyTestingTrainerId === trainer.id || !draft.chatId.trim()}
                  >
                    {monthlyTestingTrainerId === trainer.id ? "Отправляю..." : "Тест месяца"}
                  </button>
                </div>

                {monthlyPreview ? (
                  <div className="admin-log-card">
                    <div className="muted" style={{ marginBottom: 12 }}>
                      Месяц: {monthlyPreview.monthStart} · отчетов: {monthlyPreview.reports.length} ·
                      пропущено без тренировок: {monthlyPreview.skipped}
                      {!monthlyPreview.trainerHasChatId ? " · chat id не задан" : ""}
                    </div>
                    {monthlyPreview.reports.length === 0 ? (
                      <div className="muted">Для выбранного месяца нет спортсменов с тренировками.</div>
                    ) : (
                      <div className="list">
                        {monthlyPreview.reports.map((report) => (
                          <div key={report.athleteUserId} className="list-row">
                            <div>
                              <strong>{report.athleteName}</strong>
                              <div className="muted">
                                Тренировок: {report.workoutCount} · Объем:{" "}
                                {formatDistanceKm(report.totalDistanceMeters)} · Время:{" "}
                                {formatDuration(report.totalMovingTimeSeconds)} · Набор:{" "}
                                {Math.round(report.totalElevationGain)} м
                              </div>
                              <div className="muted">
                                Темп: {formatPace(report.averageSpeed)} · Пульс:{" "}
                                {formatHeartRate(report.averageHeartrate)}
                              </div>
                              <div className="muted">
                                {Array.isArray(report.zonePercentages)
                                  ? "Зоны: " + report.zonePercentages.map(z => `${z.label} ${z.percent}%`).join(" · ")
                                  : "Недостаточно данных пульса"}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </section>
      </>
      ) : null}
    </div>
  );
}

// Ник Telegram для входа в Mini App: при первом входе по нику запоминаем id Telegram
function TelegramLoginField({ user, onSaved }: { user: AdminUser; onSaved: () => void }) {
  const showToast = useToast();
  const [value, setValue] = useState(user.telegram_username ? `@${user.telegram_username}` : "");
  const [pending, setPending] = useState(false);
  const saved = user.telegram_username ? `@${user.telegram_username}` : "";
  const dirty = value.trim() !== saved;

  async function save(nextValue: string | null) {
    setPending(true);
    try {
      const result = await api<{ telegram_username: string | null }>(`/api/admin/users/${user.id}/telegram`, {
        method: "PUT",
        body: JSON.stringify({ username: nextValue })
      });
      setValue(result.telegram_username ? `@${result.telegram_username}` : "");
      onSaved();
    } catch (error) {
      showToast("error", error instanceof Error ? error.message : "Не удалось сохранить");
    } finally {
      setPending(false);
    }
  }

  async function unlink() {
    if (!window.confirm(`Отвязать Telegram у ${user.full_name}? Следующий вход снова сверит ник.`)) return;
    setPending(true);
    try {
      await api(`/api/admin/users/${user.id}/telegram`, { method: "DELETE" });
      onSaved();
    } catch (error) {
      showToast("error", error instanceof Error ? error.message : "Не удалось отвязать");
    } finally {
      setPending(false);
    }
  }

  return (
    <form
      className="admin-telegram-login"
      onSubmit={(event) => {
        event.preventDefault();
        void save(value.trim() || null);
      }}
    >
      <input
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder="@ник в Telegram"
        aria-label={`Telegram ${user.full_name}`}
        disabled={pending}
      />
      {dirty ? (
        <button type="submit" className="ghost-button compact-button" disabled={pending}>
          Сохранить
        </button>
      ) : user.telegram_linked ? (
        <>
          <span className="telegram-login-status is-linked">привязан</span>
          <button type="button" className="ghost-button compact-button" onClick={unlink} disabled={pending}>
            Отвязать
          </button>
        </>
      ) : user.telegram_username ? (
        <span className="telegram-login-status">ждёт первого входа</span>
      ) : null}
    </form>
  );
}
