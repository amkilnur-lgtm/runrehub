import test from "node:test";
import assert from "node:assert/strict";

test("Настройка профиля имеет приоритет над Telegram, Авто возвращает текущую тему", async () => {
  const dataset = { theme: "light" };
  const stored = new Map([["rr-theme", "light"]]);
  globalThis.document = { documentElement: { dataset } };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    setItem: (key, value) => stored.set(key, value),
    removeItem: key => stored.delete(key)
  } });
  const { getThemeChoice, setThemeChoice, setTelegramTheme } = await import("../src/theme.ts");
  setTelegramTheme("dark");
  assert.equal(getThemeChoice(), "light");
  assert.equal(dataset.theme, "light");
  setThemeChoice("dark");
  setTelegramTheme("light");
  assert.equal(dataset.theme, "dark");
  assert.equal(stored.get("rr-theme"), "dark");
  setThemeChoice("auto");
  assert.equal(stored.has("rr-theme"), false);
  assert.equal(dataset.theme, "light");
  setTelegramTheme("dark");
  assert.equal(dataset.theme, "dark");
  setTelegramTheme(undefined);
  assert.equal(dataset.theme, undefined);
  globalThis.localStorage.setItem = () => { throw Error("Нет доступа"); };
  setThemeChoice("light");
  setTelegramTheme("dark");
  assert.equal(dataset.theme, "light");
});
