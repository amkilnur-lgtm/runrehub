import test from "node:test";
import assert from "node:assert/strict";
import { lapDistanceColumn } from "../src/lap-distance.ts";

function column(distances) {
  const { header, format } = lapDistanceColumn(distances.map(distance_meters => ({ distance_meters })));
  return [header, ...distances.map(format)];
}

test("километровые круги с погрешностью часов", () => {
  assert.deepEqual(column([995, 998, 999, 1000, 1001, 1004, 1005]), ["Км", "1,00", "1,00", "1,00", "1,00", "1,00", "1,00", "1,01"]);
});
test("короткие повторы сохраняют фактические метры", () => {
  assert.deepEqual(column([91, 100, 200, 400, 800, 994]), ["М", "91", "100", "200", "400", "800", "994"]);
});
test("неполный последний круг не переводит километры в метры", () => {
  assert.deepEqual(column([999, 1001, 237]), ["Дист.", "1,00 км", "1,00 км", "237 м"]);
});
test("у каждого отрезка смешанной тренировки есть единица измерения", () => {
  assert.deepEqual(column([12000, 0, 100, 200, 999, 400, 1500]), ["Дист.", "12,00 км", "—", "100 м", "200 м", "1,00 км", "400 м", "1,50 км"]);
});
