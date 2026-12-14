// Удаление файла на диске повторяется и после перезапуска, в том числе при каскадном удалении пользователя.
export async function up(pgm) {
  pgm.sql(`
    create table pending_lab_deletions (
      stored_name text primary key,
      queued_at timestamptz not null default now()
    );
    create function queue_lab_deletion() returns trigger language plpgsql as $$
    begin
      insert into pending_lab_deletions(stored_name) values (old.stored_name) on conflict do nothing;
      return old;
    end $$;
    create trigger lab_file_deleted after delete on lab_files
      for each row execute function queue_lab_deletion();
  `);
}

export async function down(pgm) {
  pgm.sql(`
    drop trigger lab_file_deleted on lab_files;
    drop function queue_lab_deletion();
    drop table pending_lab_deletions;
  `);
}
