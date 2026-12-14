import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import type { FastifyInstance } from "fastify";

import { pool } from "./db.js";

// Файлы анализов: server/uploads/labs (тот же docker volume, что и аватары, но НЕ под статикой —
// статика отдаёт только uploads/avatars). Открываются по подписанной ссылке на 30 минут.
export const LAB_MIME = new Map([
  ["application/pdf", "pdf"],
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"],
  ["image/heic", "heic"],
  ["image/heif", "heif"]
]);
export const MAX_LAB_BYTES = 10 * 1024 * 1024;
const labsDir = path.join(process.cwd(), "server", "uploads", "labs");

function day(value: unknown) {
  if (value instanceof Date) {
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;
  }
  return String(value).slice(0, 10);
}

export async function listLabFiles(userId: number) {
  const { rows } = await pool.query(
    `select id, taken_on, title, mime, size_bytes, original_name from lab_files where user_id = $1 order by taken_on desc, id desc`,
    [userId]
  );
  return rows.map((row) => ({
    id: Number(row.id),
    taken_on: day(row.taken_on),
    title: row.title ?? null,
    mime: String(row.mime),
    size_bytes: Number(row.size_bytes),
    original_name: row.original_name ?? null
  }));
}

export async function saveLabFile(userId: number, input: { buffer: Buffer; mime: string; takenOn: string; title: string | null; originalName: string | null }) {
  const ext = LAB_MIME.get(input.mime);
  if (!ext) throw Object.assign(new Error("Можно фото или PDF"), { statusCode: 400 });
  if (!input.buffer.length) throw Object.assign(new Error("Файл пустой"), { statusCode: 400 });
  if (input.buffer.length > MAX_LAB_BYTES) throw Object.assign(new Error("Файл больше 10 МБ"), { statusCode: 400 });
  await fs.mkdir(labsDir, { recursive: true });
  const storedName = `u${userId}-${Date.now()}-${crypto.randomBytes(8).toString("hex")}.${ext}`;
  const file = path.join(labsDir, storedName);
  try {
    await fs.writeFile(file, input.buffer);
    const saved = await pool.query(
      `insert into lab_files (user_id, taken_on, title, mime, size_bytes, stored_name, original_name)
       select id, $2, $3, $4, $5, $6, $7 from users where id = $1 and health_consent_at is not null for update`,
      [userId, input.takenOn, input.title, input.mime, input.buffer.length, storedName, input.originalName]
    );
    if (!saved.rowCount) throw Object.assign(new Error("Сначала подтвердите согласие"), { statusCode: 403 });
  } catch (error) {
    await fs.rm(file, { force: true });
    throw error;
  }
}

export async function flushLabDeletions() {
  const { rows } = await pool.query(`select stored_name from pending_lab_deletions order by queued_at limit 100`);
  for (const { stored_name } of rows) {
    try {
      await fs.rm(path.join(labsDir, path.basename(stored_name)), { force: true });
      await pool.query(`delete from pending_lab_deletions where stored_name = $1`, [stored_name]);
    } catch (error) {
      // Неудачный файл не должен задерживать остальные.
      await pool.query(`update pending_lab_deletions set queued_at = now() where stored_name = $1`, [stored_name]);
      console.error("Не удалось удалить вложение", (error as NodeJS.ErrnoException).code);
    }
  }
}

export async function deleteLabFile(userId: number, fileId: number) {
  await pool.query(`delete from lab_files where id = $1 and user_id = $2`, [fileId, userId]);
  await flushLabDeletions();
}

export async function readLabFile(fileId: number, viewerId: number) {
  // Ссылка из Telegram открывается без cookie. Проверяем, сохранился ли доступ
  // у получателя ссылки с момента её выдачи, в том числе при смене тренера.
  const { rows } = await pool.query(
    `select f.user_id, f.mime, f.stored_name, f.original_name, f.taken_on
       from lab_files f join users u on u.id = f.user_id
      where f.id = $1 and u.health_consent_at is not null
        and (u.id = $2 or (u.role = 'athlete' and u.health_share_coach and u.coach_id = $2
             and exists (select 1 from users c where c.id = $2 and c.role = 'trainer')))`,
    [fileId, viewerId]
  );
  const row = rows[0];
  if (!row) return null;
  const buffer = await fs.readFile(path.join(labsDir, path.basename(String(row.stored_name)))).catch(() => null);
  if (!buffer) return null;
  return { userId: Number(row.user_id), mime: String(row.mime), buffer, name: String(row.original_name ?? `analysis-${day(row.taken_on)}`) };
}

// подписанная ссылка на файл: тот же секрет, что у сессий, но kind «lab» — входа на сайт не даёт
export function labFileUrl(app: FastifyInstance, fileId: number, viewerId: number) {
  return `/api/lab-file?t=${encodeURIComponent(app.jwt.sign({ kind: "lab", fileId, viewerId } as never, { expiresIn: "30m" }))}`;
}
