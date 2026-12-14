import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";

import { useApi } from "../hooks/useApi";
import { useClubLike } from "../lib-congrats";
import { UserAvatar } from "./UserAvatar";

// «В клубе» внизу главной: 2–3 поддерживающих события, без чужих темпа и пульса.
// Нет событий — нет блока. «Скрыть» запоминается на этом устройстве.
type ClubEvent = {
  kind: "birthday" | "record" | "return";
  athlete_id: number;
  full_name: string;
  avatar_url: string | null;
  text: string;
  sub: string;
  liked_by_me: boolean;
  workout_id: number | null;
};

const HIDE_KEY = "rr-home-club-hidden";

function readHidden() {
  try {
    return localStorage.getItem(HIDE_KEY) === "1";
  } catch {
    return false;
  }
}

export function ClubEvents() {
  const [hidden, setHidden] = useState(readHidden);
  const { data } = useApi<{ events: ClubEvent[] }>(hidden ? null : "/api/athlete/club-events");
  const navigate = useNavigate();
  const { like, busy, liked } = useClubLike();
  if (hidden || !data?.events.length) return null;

  return (
    <div>
      <div className="ds-grp">
        <span>В клубе</span>
        <button
          type="button"
          className="ds-link club-ev-hide"
          onClick={() => {
            try {
              localStorage.setItem(HIDE_KEY, "1");
            } catch {
              /* приватный режим — просто скрываем до перезагрузки */
            }
            setHidden(true);
          }}
        >
          скрыть
        </button>
      </div>
      <div className="ds-list">
        {data.events.map((event) => {
          const id = event.kind === "return" ? null : event.workout_id;
          const done = id && (event.liked_by_me || liked.includes(id));
          const action = !id ? "Открыть профиль" : done ? "Лайк поставлен ✓" : "Поставить лайк пробежке";
          return (
            <button key={`${event.kind}-${event.athlete_id}`} type="button" className="ds-li club-ev"
              disabled={Boolean(id && (done || busy))}
              onClick={() => id ? void like(id) : navigate(`/athlete/athletes/${event.athlete_id}`)}>
              <UserAvatar fullName={event.full_name} avatarUrl={event.avatar_url} className="club-av" />
              <div className="ds-m">
                <b>{event.text}</b>
                {event.sub && <span>{event.sub}</span>}
                <span>{action}</span>
              </div>
            </button>
          );
        })}
        <Link to="/athlete/feed" className="ds-li mate-more">
          Вся лента ›
        </Link>
      </div>
    </div>
  );
}
