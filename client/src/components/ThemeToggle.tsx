import { useResolvedTheme } from "../hooks/useResolvedTheme";
import { setThemeChoice } from "../theme";

export function ThemeToggle() {
  const theme = useResolvedTheme();

  function toggle() {
    setThemeChoice(theme === "dark" ? "light" : "dark");
  }

  return (
    <button
      type="button"
      className="ghost-button theme-toggle"
      onClick={toggle}
      aria-label={theme === "dark" ? "Включить светлую тему" : "Включить тёмную тему"}
      title={theme === "dark" ? "Светлая тема" : "Тёмная тема"}
    >
      {theme === "dark" ? (
        <svg viewBox="0 0 24 24" className="theme-toggle-icon" aria-hidden="true">
          <circle cx="12" cy="12" r="4.4" fill="none" stroke="currentColor" strokeWidth="2" />
          <path
            d="M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M18.4 5.6l-1.6 1.6M7.2 16.8l-1.6 1.6"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" className="theme-toggle-icon" aria-hidden="true">
          <path
            d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinejoin="round"
          />
        </svg>
      )}
    </button>
  );
}
