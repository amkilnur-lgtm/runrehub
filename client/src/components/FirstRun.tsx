import { formatAgo } from "../lib";

export type WatchStatus = {
  connected_at: string | null;
  last_synced_at: string | null;
  sync_failed: boolean;
};

function guidance(status: WatchStatus) {
  if (!status.connected_at) return [
    "Подключите часы",
    "Попросите администратора клуба подключить ваш аккаунт intervals.icu. После подключения пробежки будут загружаться автоматически."
  ];
  if (status.sync_failed) return [
    "Не удалось загрузить пробежки",
    "Синхронизация не удалась. Если ошибка повторится, попросите администратора клуба проверить подключение к intervals.icu."
  ];
  if (!status.last_synced_at) return [
    "Ждём первую синхронизацию",
    "Аккаунт intervals.icu подключён. После первой синхронизации здесь появятся ваши пробежки."
  ];
  return [
    "Ждём первую пробежку",
    "Пока пробежек нет. После тренировки синхронизируйте часы с приложением и проверьте, что запись появилась в intervals.icu."
  ];
}

export function FirstRun({ status, refresh }: { status: WatchStatus; refresh: () => void }) {
  const [title, detail] = guidance(status);
  return (
    <section className="ds-block ds-pad first-run" aria-live="polite">
      <h2>{title}</h2>
      <p className="ds-sub">{detail}</p>
      {status.last_synced_at && <p className="ds-sub">Последняя успешная синхронизация {formatAgo(status.last_synced_at)}</p>}
      <button type="button" className="ds-link" onClick={refresh}>Обновить статус</button>
    </section>
  );
}
