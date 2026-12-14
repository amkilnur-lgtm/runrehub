// Общий расчёт для браузера, Telegram и статистики. Модуль без серверных зависимостей.
export function zoneIndex(bpm: number, bounds: number[]) {
  let index = 0;
  while (index < 4 && bpm > bounds[index]!) index += 1;
  return index;
}

export function zoneRangeLabels(bounds: number[]) {
  return [0, 1, 2, 3, 4].map((zone) =>
    zone === 0 ? `до ${bounds[0]}` : zone === 4 ? `${bounds[3]! + 1}+` : `${bounds[zone - 1]! + 1}–${bounds[zone]}`
  );
}

// время в 5 зонах по потокам пульса и времени; длинные дыры (паузы записи) не считаем
export function zoneSeconds5(heartrate: number[], time: number[], bounds: number[]) {
  const seconds = [0, 0, 0, 0, 0];
  const size = Math.min(heartrate.length, time.length);
  for (let i = 1; i < size; i += 1) {
    const dt = Number(time[i]) - Number(time[i - 1]);
    const bpm = Number(heartrate[i]);
    if (!(dt > 0 && dt <= 30) || !(bpm >= 60 && bpm <= 230)) continue;
    seconds[zoneIndex(bpm, bounds)] += dt;
  }
  return seconds.map(Math.round);
}

export type ZonePercentages = Array<{ label: string; percent: number }>;

export function zoneShares(seconds: number[], bounds: number[]): ZonePercentages | null {
  const total = seconds.reduce((sum, value) => sum + value, 0);
  if (total < 60) return null;
  // проценты в сумме ровно 100
  const raw = seconds.map((value) => (value / total) * 100);
  const percents = raw.map(Math.floor);
  let rest = 100 - percents.reduce((sum, value) => sum + value, 0);
  raw
    .map((value, index) => ({ index, frac: value - Math.floor(value) }))
    .sort((a, b) => b.frac - a.frac)
    .forEach(({ index }) => {
      if (rest > 0) {
        percents[index] += 1;
        rest -= 1;
      }
    });
  return zoneRangeLabels(bounds).map((label, index) => ({ label, percent: percents[index]! }));
}

export function workoutZoneShares(hr: number[], time: number[], bounds: number[]) {
  if (Math.min(hr.length, time.length) < 30) return null;
  return zoneShares(zoneSeconds5(hr, time, bounds), bounds);
}
