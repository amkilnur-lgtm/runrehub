// Mini App: Telegram открывает сайт с подписанными данными пользователя в адресе
// (#tgWebAppData=...). Забираем их при старте, пока роутер не трогал адрес, и
// держим в sessionStorage, чтобы вход пережил перезагрузку страницы внутри Telegram.
const STORAGE_KEY = "rr-telegram-init-data";
const TELEGRAM_SCRIPT_URL = "https://telegram.org/js/telegram-web-app.js";

type TelegramWebApp = {
  ready: () => void;
  colorScheme?: "dark" | "light";
  onEvent?: (event: "themeChanged" | "viewportChanged", callback: () => void) => void;
  viewportHeight?: number;
  enableClosingConfirmation?: () => void;
  disableClosingConfirmation?: () => void;
  expand: () => void;
  isVersionAtLeast?: (version: string) => boolean;
  shareToStory?: (mediaUrl: string, params?: { text?: string }) => void;
  BackButton?: { show: () => void; hide: () => void; onClick: (cb: () => void) => void; offClick: (cb: () => void) => void };
  HapticFeedback?: { impactOccurred: (style: "light" | "medium") => void };
  // Bot API 7.7+: свайп вниз по странице больше не сворачивает мини-апп
  disableVerticalSwipes?: () => void;
  // Bot API 6.9+: разрешить боту писать в личку (иначе ответы тренера не дойдут)
  requestWriteAccess?: (callback?: (allowed: boolean) => void) => void;
};

export function getTelegramWebApp(): TelegramWebApp | null {
  return (window as unknown as { Telegram?: { WebApp?: TelegramWebApp } }).Telegram?.WebApp ?? null;
}

function readInitData(): string | null {
  const hash = window.location.hash.startsWith("#") ? window.location.hash.slice(1) : "";
  const fromHash = hash ? new URLSearchParams(hash).get("tgWebAppData") : null;
  if (fromHash) {
    try {
      sessionStorage.setItem(STORAGE_KEY, fromHash);
    } catch {
      // приватный режим — обойдёмся без сохранения
    }
    return fromHash;
  }
  try {
    return sessionStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

export const telegramInitData = readInitData();
export const isTelegramMiniApp = Boolean(telegramInitData);

let drafts = 0;
export function hasTelegramDraft() {
  return drafts > 0;
}

function syncClosingConfirmation() {
  const app = getTelegramWebApp();
  if (!app?.isVersionAtLeast?.("6.2")) return;
  if (drafts) app.enableClosingConfirmation?.();
  else app.disableClosingConfirmation?.();
}

export function registerTelegramDraft() {
  if (++drafts === 1) syncClosingConfirmation();
  return () => {
    if (--drafts === 0) syncClosingConfirmation();
  };
}

// Запуск по ссылке t.me/<бот>?startapp=trainer_workouts_12 (кнопки бота в группе):
// Telegram открывает главную мини-аппа, а нужная страница — в start_param. Переходим
// до создания роутера; чужой раздел дальше сам заменит RequireRole.
// Параметр есть только в свежем адресе запуска — после перезагрузки повторно не сработает.
(function openStartPage() {
  const hash = window.location.hash.startsWith("#") ? window.location.hash.slice(1) : "";
  const params = hash ? new URLSearchParams(hash) : null;
  const start =
    params?.get("tgWebAppStartParam") ??
    new URLSearchParams(params?.get("tgWebAppData") ?? "").get("start_param");
  if (!start || !/^(trainer|athlete)(_[a-z0-9]+)*$/.test(start)) return;
  // главная мини-аппа может быть настроена как "/" или как раздел роли
  if (!/^\/((trainer|athlete|admin)\/?)?$/.test(window.location.pathname)) return;
  window.history.replaceState(null, "", `/${start.replaceAll("_", "/")}${window.location.hash}`);
})();

// Скрипт Telegram нужен только внутри Mini App (раскрыть на весь экран, убрать заставку),
// поэтому в обычном браузере его не грузим вовсе
if (isTelegramMiniApp) {
  const script = document.createElement("script");
  script.src = TELEGRAM_SCRIPT_URL;
  script.async = true;
  script.onload = () => {
    const webApp = getTelegramWebApp();
    webApp?.ready();
    webApp?.expand();
    if (!webApp) return;
    const applyTheme = () => {
      if (webApp.colorScheme) document.documentElement.dataset.theme = webApp.colorScheme;
    };
    applyTheme();
    webApp.onEvent?.("themeChanged", applyTheme);
    // В разных клиентах клавиатура меняет либо окно, либо только видимую область.
    let fullHeight = window.innerHeight;
    const syncViewport = () => {
      const height = Math.min(window.visualViewport?.height ?? innerHeight, webApp.viewportHeight || innerHeight);
      const editing = document.activeElement?.matches("textarea, input, [contenteditable=true]");
      if (!editing) fullHeight = innerHeight;
      document.documentElement.classList.toggle("tg-keyboard", Boolean(editing && fullHeight - height > 120));
    };
    webApp.onEvent?.("viewportChanged", syncViewport);
    window.visualViewport?.addEventListener("resize", syncViewport);
    window.addEventListener("resize", syncViewport);
    document.addEventListener("focusin", syncViewport);
    document.addEventListener("focusout", syncViewport);
    syncViewport();
    syncClosingConfirmation();
    window.dispatchEvent(new Event("rr-telegram-ready"));
    // иначе свайп вниз у верха страницы тянет и закрывает мини-апп вместо прокрутки;
    // закрыть по-прежнему можно свайпом за шапку Telegram или кнопкой «Закрыть»
    if (webApp?.isVersionAtLeast?.("7.7")) webApp.disableVerticalSwipes?.();
    // Спрашиваем один раз: кто уже писал боту, тому Telegram окно не покажет
    try {
      if (webApp?.isVersionAtLeast?.("6.9") && !localStorage.getItem("rr-tg-write")) {
        webApp.requestWriteAccess?.((allowed) => {
          try {
            localStorage.setItem("rr-tg-write", allowed ? "yes" : "no");
          } catch {
            // без хранилища спросим в следующий раз
          }
        });
      }
    } catch {
      // старый клиент Telegram — без запроса
    }
  };
  document.head.appendChild(script);
}
