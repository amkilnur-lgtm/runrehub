// Общая выборка для workouts w с left join workout_corrections wc.
// Если измерения остались только за границей обрезки, средний пульс неизвестен.
// Ручные правки времени или дистанции не удаляют точки записи.
export const averageHeartrateSql = `(case when wc.kind in ('trim', 'gps_autofix')
  then wc.corrected_average_heartrate
  else coalesce(wc.corrected_average_heartrate, w.average_heartrate) end)`;
