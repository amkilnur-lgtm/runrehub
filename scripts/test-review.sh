#!/usr/bin/env bash
# Тесты интеграции с чистой временной PostgreSQL. Нужны Node 24, pg_config и initdb.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
npm run build -w server
export PATH="$(pg_config --bindir):$PATH"
temp=$(mktemp -d /tmp/runrehab-check.XXXXXXXX)
cd "$temp"
cleanup() {
  if [[ -f pg/postmaster.pid ]]; then pg_ctl -D pg -m fast -w stop || return; fi
  cd "$root"
  rm -rf -- "$temp"
}
trap cleanup EXIT
unset PGHOST PGHOSTADDR PGPORT PGUSER PGDATABASE PGSERVICE PGOPTIONS
initdb -D pg -A trust -E UTF8 --locale=C >/dev/null
pg_ctl -D pg -o "-h '' -k $temp -c timezone=UTC" -l "$temp/server.log" -w start
createdb -h "$temp" rr_test
export DATABASE_URL="postgresql://localhost/rr_test?host=$temp" TZ=UTC NODE_ENV=development
export ADMIN_PASSWORD=testingonly JWT_SECRET=isolatedtestonly TELEGRAM_BOT_TOKEN=test-only
export STRAVA_TOKEN_ENCRYPTION_KEY=isolated-test-token-key
node "$root/scripts/test-review.mjs"

# Восстановление тестовой базы и вложений в отдельное место.
export PGHOST="$temp"
pg_dump -Fc -f backup.dump rr_test
tar -cf uploads.tar server/uploads
createdb rr_restored
pg_restore --exit-on-error -d rr_restored backup.dump
mkdir restored
tar -xf uploads.tar -C restored
file=$(psql -XAt -d rr_restored -c 'select stored_name from lab_files where user_id=21')
test "$(cat "restored/server/uploads/labs/$file")" = backup-sample
echo "PASS restored PostgreSQL and attachment"
