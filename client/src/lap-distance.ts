// В километрах показываем сотые. Уже 995 м округляются до 1,00 км.
function useKilometers(meters: number) {
  return Math.round(meters / 10) >= 100;
}

export function lapDistanceColumn(laps: readonly { distance_meters: number }[]) {
  const hasKm = laps.some(({ distance_meters }) => useKilometers(distance_meters));
  const hasMeters = laps.some(({ distance_meters }) => distance_meters > 0 && !useKilometers(distance_meters));
  const mixed = hasKm && hasMeters;

  return {
    header: mixed ? "Дист." : hasMeters ? "М" : "Км",
    mixed,
    format(meters: number) {
      if (!Number.isFinite(meters) || meters <= 0) return "—";
      if (!useKilometers(meters)) return String(Math.round(meters)) + (mixed ? " м" : "");
      const km = (Math.round(meters / 10) / 100).toFixed(2).replace(".", ",");
      return km + (mixed ? " км" : "");
    },
  };
}
