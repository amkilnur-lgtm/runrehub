import { useEffect, useState } from "react";

import { api } from "../api";
import { useToast } from "./ToastProvider";

type AthleteOption = {
  id: number;
  full_name: string;
  username: string;
  icu_athlete_id: string | null;
};

type YearHistoryMonth = {
  month: number;
  label: string;
  dbCount: number;
  dbMeters: number;
  sourceCount: number;
  sourceMeters: number;
  matchedCount: number;
  missingCount: number;
  missingMeters: number;
  conflictCount: number;
  excludedCount: number;
};

type ConflictTarget = {
  workoutId: number;
  name: string;
  startDate: string;
  distanceMeters: number;
  movingTimeSeconds: number;
  source: string;
};

type ClassifiedActivity = {
  activityId: string;
  stravaId: string | null;
  name: string;
  startDate: string;
  month: number;
  distanceMeters: number;
  movingTimeSeconds: number;
  deviceName: string | null;
  status: "matched" | "missing" | "conflict" | "excluded";
  conflictWith: ConflictTarget | null;
};

type YearHistoryPreview = {
  athlete: { id: number; fullName: string };
  connected: boolean;
  icuAthleteId: string | null;
  year: number;
  period: string | null;
  months: YearHistoryMonth[];
  totals: {
    dbCount: number;
    dbMeters: number;
    sourceCount: number;
    sourceMeters: number;
    matchedCount: number;
    missingCount: number;
    missingMeters: number;
    conflictCount: number;
    excludedCount: number;
  };
  missing: ClassifiedActivity[];
  conflicts: ClassifiedActivity[];
};

type YearHistoryImportResult = {
  ok: true;
  year: number;
  candidates: number;
  imported: number;
  deduped: number;
  failed: number;
  rateLimited: boolean;
  firstError: string | null;
};

const clubYearFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Yekaterinburg",
  year: "numeric"
});

const clubDateTimeFmt = new Intl.DateTimeFormat("ru-RU", {
  timeZone: "Asia/Yekaterinburg",
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit"
});

function km(meters: number) {
  return `${(meters / 1000).toFixed(1).replace(".", ",")} км`;
}

function duration(seconds: number) {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`
    : `${m}:${String(rem).padStart(2, "0")}`;
}

export function AdminYearHistoryCard({ athletes }: { athletes: AthleteOption[] }) {
  const toast = useToast();
  const defaultYear = Number(clubYearFmt.format(new Date())) || 2026;
  const [athleteId, setAthleteId] = useState("");
  const [year, setYear] = useState(String(defaultYear));
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<YearHistoryPreview | null>(null);

  const selectedAthlete = athletes.find((a) => String(a.id) === athleteId);

  useEffect(() => {
    setPreview(null);
    setError(null);
  }, [athleteId, year]);

  async function runPreview() {
    if (!selectedAthlete || loading || importing) return;
    const parsedYear = Number(year);
    if (!Number.isInteger(parsedYear) || parsedYear < 2020 || parsedYear > 2100) {
      toast("error", "Укажите корректный год");
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const data = await api<YearHistoryPreview>(
        `/api/admin/athletes/${selectedAthlete.id}/year-history?year=${parsedYear}`
      );
      setPreview(data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Не удалось выполнить сверку";
      setError(msg);
      toast("error", msg);
    } finally {
      setLoading(false);
    }
  }

  async function runImport() {
    if (!selectedAthlete || !preview || preview.totals.missingCount === 0 || importing) return;
    const confirmed = window.confirm(
      `Догрузить ${preview.totals.missingCount} отсутствующих пробежек (${km(preview.totals.missingMeters)}) за ${preview.year} год для ${selectedAthlete.full_name}?\n\nСуществующие тренировки и правки тренера не изменятся, спорные пары будут пропущены, уведомления в Telegram не отправятся.`
    );
    if (!confirmed) return;

    setImporting(true);
    setError(null);
    try {
      const result = await api<YearHistoryImportResult>(
        `/api/admin/athletes/${selectedAthlete.id}/year-history/import`,
        {
          method: "POST",
          body: JSON.stringify({
            year: preview.year,
            activityIds: preview.missing.map((item) => item.activityId)
          })
        }
      );
      if (result.rateLimited) {
        toast(
          "info",
          `Импортировано ${result.imported} из ${result.candidates}, затем intervals.icu ограничил частоту (429). Нажмите «Проверить» и повторите позже.`
        );
      } else if (result.failed > 0) {
        toast(
          "error",
          `Импортировано ${result.imported}, ошибок: ${result.failed}${result.firstError ? ` (${result.firstError})` : ""}`
        );
      } else {
        toast("success", `Готово: догружено ${result.imported} пробежек за ${result.year} год`);
      }
      // Обновляем сверку после импорта
      const refreshed = await api<YearHistoryPreview>(
        `/api/admin/athletes/${selectedAthlete.id}/year-history?year=${preview.year}`
      );
      setPreview(refreshed);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Ошибка импорта";
      setError(msg);
      toast("error", msg);
    } finally {
      setImporting(false);
    }
  }

  return (
    <section className="card admin-settings-card">
      <div>
        <h2>Сверка и догрузка истории за год</h2>
        <p className="muted">
          Читает историю часов в intervals.icu за календарный год (по Екатеринбургу) без записи в базу,
          показывает помесячное сравнение и позволяет безопасно догрузить недостающие пробежки для
          «Итогов года» — без дублей, без Telegram-уведомлений и без перезаписи правок тренера.
        </p>
      </div>

      <div className="admin-settings-row" style={{ alignItems: "flex-end", flexWrap: "wrap", gap: 12 }}>
        <label className="admin-telegram-field" style={{ marginBottom: 0, flex: 1, minWidth: 220 }}>
          Спортсмен
          <select value={athleteId} onChange={(e) => setAthleteId(e.target.value)}>
            <option value="">Выберите спортсмена…</option>
            {athletes.map((a) => (
              <option key={a.id} value={a.id}>
                {a.full_name} {a.icu_athlete_id ? `(${a.icu_athlete_id})` : "(не подключён)"}
              </option>
            ))}
          </select>
        </label>

        <label className="admin-telegram-field" style={{ marginBottom: 0, width: 110 }}>
          Год
          <input
            type="number"
            min={2020}
            max={2100}
            value={year}
            onChange={(e) => setYear(e.target.value)}
          />
        </label>

        <button
          type="button"
          className="primary-button compact-button"
          disabled={!selectedAthlete || loading || importing}
          onClick={() => void runPreview()}
        >
          {loading ? "Сверяю…" : "Проверить историю"}
        </button>
      </div>

      {error ? <div className="error-box">{error}</div> : null}

      {preview ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 14, marginTop: 8 }}>
          {!preview.connected ? (
            <div className="error-box">
              У спортсмена не подключён intervals.icu — показаны только данные из базы RunRehab.
            </div>
          ) : null}

          <div className="muted" style={{ display: "flex", flexWrap: "wrap", gap: "8px 18px" }}>
            <span>
              <strong>В базе:</strong> {preview.totals.dbCount} пробежек · {km(preview.totals.dbMeters)}
              {preview.period ? ` (${preview.period})` : ""}
            </span>
            {preview.connected ? (
              <>
                <span>
                  <strong>В intervals.icu:</strong> {preview.totals.sourceCount} · {km(preview.totals.sourceMeters)}
                </span>
                <span>
                  <strong>Новых к импорту:</strong> {preview.totals.missingCount} ({km(preview.totals.missingMeters)})
                </span>
                <span>
                  <strong>Спорных пар:</strong> {preview.totals.conflictCount}
                </span>
                {preview.totals.excludedCount > 0 ? (
                  <span>
                    <strong>Исключено (удалённые):</strong> {preview.totals.excludedCount}
                  </span>
                ) : null}
              </>
            ) : null}
          </div>

          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "0.9rem" }}>
              <thead>
                <tr style={{ textAlign: "left", borderBottom: "1px solid var(--border)" }}>
                  <th style={{ padding: "6px 8px" }}>Месяц</th>
                  <th style={{ padding: "6px 8px" }}>В базе</th>
                  <th style={{ padding: "6px 8px" }}>В intervals.icu</th>
                  <th style={{ padding: "6px 8px" }}>Новые</th>
                  <th style={{ padding: "6px 8px" }}>Спорные</th>
                </tr>
              </thead>
              <tbody>
                {preview.months.map((m) => (
                  <tr key={m.month} style={{ borderBottom: "1px solid var(--border)" }}>
                    <td style={{ padding: "6px 8px" }}>{m.label}</td>
                    <td style={{ padding: "6px 8px" }}>
                      {m.dbCount > 0 ? `${m.dbCount} · ${km(m.dbMeters)}` : <span className="muted">—</span>}
                    </td>
                    <td style={{ padding: "6px 8px" }}>
                      {m.sourceCount > 0 ? `${m.sourceCount} · ${km(m.sourceMeters)}` : <span className="muted">—</span>}
                    </td>
                    <td style={{ padding: "6px 8px", fontWeight: m.missingCount > 0 ? 700 : 400 }}>
                      {m.missingCount > 0 ? `+${m.missingCount} · ${km(m.missingMeters)}` : <span className="muted">0</span>}
                    </td>
                    <td style={{ padding: "6px 8px", color: m.conflictCount > 0 ? "var(--danger)" : undefined }}>
                      {m.conflictCount > 0 ? m.conflictCount : <span className="muted">0</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {preview.missing.length > 0 ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div className="admin-settings-row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                <strong>Готово к догрузке: {preview.missing.length} пробежек ({km(preview.totals.missingMeters)})</strong>
                <button
                  type="button"
                  className="primary-button compact-button"
                  disabled={importing}
                  onClick={() => void runImport()}
                >
                  {importing ? "Импортирую…" : `Догрузить недостающие (${preview.missing.length})`}
                </button>
              </div>
              <details>
                <summary className="muted" style={{ cursor: "pointer" }}>
                  Показать список недостающих пробежек ({preview.missing.length})
                </summary>
                <div className="list" style={{ marginTop: 8 }}>
                  {preview.missing.map((item) => (
                    <div key={item.activityId} className="list-row">
                      <div>
                        <strong>{clubDateTimeFmt.format(new Date(item.startDate))}</strong> · {item.name}
                        <div className="muted">
                          {km(item.distanceMeters)} · {duration(item.movingTimeSeconds)}
                          {item.deviceName ? ` · ${item.deviceName}` : ""} · ID {item.activityId}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </details>
            </div>
          ) : preview.connected ? (
            <div className="muted">Недостающих пробежек за {preview.year} год не найдено.</div>
          ) : null}

          {preview.conflicts.length > 0 ? (
            <details>
              <summary style={{ cursor: "pointer", color: "var(--danger)" }}>
                Спорные пары — пропущены автоматически ({preview.conflicts.length})
              </summary>
              <div className="list" style={{ marginTop: 8 }}>
                {preview.conflicts.map((item) => (
                  <div key={item.activityId} className="list-row">
                    <div>
                      <strong>{clubDateTimeFmt.format(new Date(item.startDate))}</strong> · {item.name} ({km(item.distanceMeters)})
                      {item.conflictWith ? (
                        <div className="muted">
                          Похожа на запись в базе #{item.conflictWith.workoutId} ({item.conflictWith.source}):{" "}
                          {clubDateTimeFmt.format(new Date(item.conflictWith.startDate))} · {item.conflictWith.name} (
                          {km(item.conflictWith.distanceMeters)})
                        </div>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            </details>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
