import { FastifyInstance, FastifyReply } from "fastify";

import { config } from "../config.js";
import { pool } from "./db.js";
import { buildStoryCardPng } from "./telegram-notifications.js";
import { buildYearStoryPng } from "./athlete-year.js";
import { buildMonthStoryPng, isCompletedMonth } from "./athlete-month.js";

const STORY_LINK_TTL = "15m";

type StoryToken = { kind: "story"; workoutId: number } |
  { kind: "year-story"; userId: number; year: string } |
  { kind: "month-story"; userId: number; month: string };

// Подписываем тем же секретом, что и сессии, но с отдельным kind: сессионный
// токен сюда не подойдёт, а ссылка на картинку не даёт входа на сайт
async function signPngLink(reply: FastifyReply, payload: StoryToken) {
  const token = await reply.jwtSign(payload as never, { expiresIn: STORY_LINK_TTL });
  // токен в query: параметр пути в Fastify ограничен 100 символами, JWT длиннее
  return `${config.APP_URL.replace(/\/$/, "")}/api/story.png?t=${encodeURIComponent(token)}`;
}

export function signStoryLink(reply: FastifyReply, workoutId: number) {
  return signPngLink(reply, { kind: "story", workoutId });
}

export function signMonthStoryLink(reply: FastifyReply, userId: number, month: string) {
  return signPngLink(reply, { kind: "month-story", userId, month });
}

export function signYearStoryLink(reply: FastifyReply, userId: number, year: string) {
  return signPngLink(reply, { kind: "year-story", userId, year });
}

export async function storyLinkRoutes(app: FastifyInstance) {
  app.get(
    "/api/story.png",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const token = String((request.query as { t?: unknown }).t ?? "");
      let payload: StoryToken;
      try {
        payload = app.jwt.verify<StoryToken>(token);
      } catch {
        return reply.code(404).send({ message: "Ссылка устарела" });
      }
      if (payload?.kind === "year-story" && Number.isSafeInteger(payload.userId) && /^[1-9]\d{3}$/.test(payload.year)) {
        const png = await buildYearStoryPng(payload.userId, payload.year);
        if (!png) return reply.code(404).send({ message: "За этот год нет пробежек" });
        return reply.header("Content-Type", "image/png").header("Cache-Control", "private, no-store").send(png);
      }
      if (payload?.kind === "month-story" && Number.isSafeInteger(payload.userId) && isCompletedMonth(payload.month)) {
        const png = await buildMonthStoryPng(payload.userId, payload.month);
        if (!png) return reply.code(404).send({ message: "За этот месяц нет пробежек" });
        return reply.header("Content-Type", "image/png").header("Cache-Control", "private, no-store").send(png);
      }
      if (payload?.kind !== "story" || !Number.isSafeInteger(payload.workoutId)) {
        return reply.code(404).send({ message: "Ссылка устарела" });
      }
      const { rows } = await pool.query(
        `select u.full_name from workouts w join users u on u.id = w.user_id where w.id = $1`,
        [payload.workoutId]
      );
      if (!rows[0]) {
        return reply.code(404).send({ message: "Тренировка не найдена" });
      }
      const png = await buildStoryCardPng(payload.workoutId, rows[0].full_name as string);
      return reply.header("Content-Type", "image/png").header("Cache-Control", "public, max-age=900").send(png);
    }
  );
}
