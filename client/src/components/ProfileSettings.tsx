import { getThemeChoice, setThemeChoice } from "../theme";
import { useState } from "react";
import { useNavigate } from "react-router-dom";

import { useAuth } from "./AuthProvider";

// «Настройки» внизу профиля: тема (Светлая · Тёмная · Авто) и выход. Раньше — иконками в шапке.
export function ProfileSettings() {
  const { logout } = useAuth();
  const navigate = useNavigate();
  const [theme, setTheme] = useState(getThemeChoice);
  return (
    <div>
      <div className="ds-grp">
        <span>Настройки</span>
      </div>
      <div className="ds-list">
        <div className="ds-li me-row me-theme-row">
          <div className="ds-m">
            <b>Тема</b>
          </div>
          <div className="ds-seg me-theme" role="group" aria-label="Тема">
            {(
              [
                ["light", "Светлая"],
                ["dark", "Тёмная"],
                ["auto", "Авто"]
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={theme === value}
                onClick={() => {
                  setTheme(value);
                  setThemeChoice(value);
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <button
          type="button"
          className="ds-li me-row me-logout"
          onClick={async () => {
            if (!window.confirm("Выйти из RunRehab?")) return;
            await logout();
            navigate("/");
          }}
        >
          Выйти
        </button>
      </div>
    </div>
  );
}
