type Theme = "light" | "dark";
export type ThemeChoice = Theme | "auto";

const STORAGE_KEY = "rr-theme";

// До загрузки приложения index.html уже применил сохранённую тему.
const initialTheme = document.documentElement.dataset.theme;
let choice: ThemeChoice = initialTheme === "light" || initialTheme === "dark" ? initialTheme : "auto";
let telegramTheme: Theme | undefined;

export function getThemeChoice() {
  return choice;
}

function applyTheme() {
  const resolved = choice === "auto" ? telegramTheme : choice;
  if (resolved) document.documentElement.dataset.theme = resolved;
  else delete document.documentElement.dataset.theme; // системная тема через prefers-color-scheme
}

export function setTelegramTheme(theme: Theme | undefined) {
  telegramTheme = theme;
  if (choice === "auto") applyTheme();
}

export function setThemeChoice(value: ThemeChoice) {
  choice = value;
  applyTheme();
  try {
    if (value === "auto") localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, value);
  } catch {
    // Без доступа к хранилищу сохраняем выбор до перезагрузки.
  }
}
