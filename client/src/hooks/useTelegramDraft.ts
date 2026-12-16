import { useEffect } from "react";
import { isTelegramMiniApp, registerTelegramDraft } from "../telegram";

// В одной тренировке могут одновременно быть открыты личный и клубный чаты.
export function useTelegramDraft(active: boolean) {
  useEffect(() => {
    if (isTelegramMiniApp && active) return registerTelegramDraft();
  }, [active]);
}
