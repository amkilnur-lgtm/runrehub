// Старые сводки могли учитывать весь трек даже после обрезки.
// При следующем чтении сводки будут построены заново из сохранённых данных.
export async function up(pgm) {
  pgm.sql(`
    delete from workout_hr_zones where workout_id in (select workout_id from workout_corrections);
    delete from workout_pace_zones where workout_id in (select workout_id from workout_corrections);
  `);
}

export async function down() {
  // Устаревшие производные данные не восстанавливаем.
}
