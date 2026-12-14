import { useState } from "react";
import { api } from "./api";
import { forgetApiCache } from "./hooks/useApi";
import { useToast } from "./components/ToastProvider";

// Одно действие для клуба, главной и профиля. Повторный лайк ничего не меняет.
export function useClubLike() {
  const toast = useToast();
  const [liked, setLiked] = useState<number[]>([]);
  const [busy, setBusy] = useState<number | null>(null);
  async function like(id: number) {
    if (busy || liked.includes(id)) return;
    setBusy(id);
    try {
      const result = await api<{ added: boolean }>(`/api/athlete/workouts/${id}/like`, { method: "POST" });
      setLiked(previous => [...previous, id]);
      forgetApiCache("/api/athlete/");
      toast("success", result.added ? "Лайк поставлен" : "Вы уже ставили лайк");
    } catch (error) {
      toast("error", error instanceof Error ? error.message : "Не удалось поставить лайк");
    } finally {
      setBusy(null);
    }
  }
  return { like, busy, liked };
}
