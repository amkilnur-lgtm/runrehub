// «Задание на неделю» от тренера спортсмену: хранится в coach_notes рядом с личной заметкой,
// но показывается и спортсмену на Главной, и тренеру в плашке контекста при разборе пробежек.
export async function up(pgm) {
  pgm.sql(`
    alter table coach_notes
      add column if not exists weekly_focus text not null default '',
      add column if not exists weekly_focus_updated_at timestamptz;
  `);
}

export async function down(pgm) {
  pgm.sql(`
    alter table coach_notes
      drop column if exists weekly_focus_updated_at,
      drop column if exists weekly_focus;
  `);
}
