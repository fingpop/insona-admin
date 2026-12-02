#!/usr/bin/env bash
set -euo pipefail

DB_PATH="prisma/dev.db"
BACKUP_DIR="data/backups"
HOURLY_DAYS=90
EVENT_DAYS=7
KEEP_RECENT_EVENTS=0
SKIP_VACUUM=0
APPLY=0
FORCE=0

usage() {
  cat <<'EOF'
Usage: bash scripts/slim-db.sh [options]

Safe SQLite maintenance & slimming script (defaults to read-only dry-run).

Options:
  --db <path>                  SQLite DB path (default: prisma/dev.db)
  --backup-dir <dir>           Backup directory (default: data/backups)
  --hourly-days <N>            Retain EnergyHourly for N days (default: 90)
  --event-days <N>             Retain DashboardEvent for N days (default: 7)
  --keep-recent-events <N>     If > 0, keep at most newest N DashboardEvent rows (default: 0)
  --skip-vacuum                Skip VACUUM in --apply mode
  --apply                      Execute changes (without this flag, runs read-only dry-run)
  --force                      Bypass active-service/open-file safety check
  -h, --help                   Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --db)
      DB_PATH="$2"; shift 2 ;;
    --backup-dir)
      BACKUP_DIR="$2"; shift 2 ;;
    --hourly-days)
      HOURLY_DAYS="$2"; shift 2 ;;
    --event-days)
      EVENT_DAYS="$2"; shift 2 ;;
    --keep-recent-events)
      KEEP_RECENT_EVENTS="$2"; shift 2 ;;
    --skip-vacuum)
      SKIP_VACUUM=1; shift ;;
    --apply)
      APPLY=1; shift ;;
    --force)
      FORCE=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1 ;;
  esac
done

for num_var in HOURLY_DAYS EVENT_DAYS KEEP_RECENT_EVENTS; do
  val="${!num_var}"
  if ! [[ "$val" =~ ^[0-9]+$ ]]; then
    echo "Invalid integer for $num_var: $val" >&2
    exit 1
  fi
done

if ! command -v sqlite3 >/dev/null 2>&1; then
  echo "sqlite3 command not found" >&2
  exit 1
fi

if [[ ! -f "$DB_PATH" ]]; then
  echo "Database file not found: $DB_PATH" >&2
  exit 1
fi

BUSINESS_TABLES=(
  "Gateway"
  "Room"
  "Device"
  "Scene"
  "SceneAction"
  "ScheduledTask"
  "PanelSceneBinding"
  "SystemSetting"
  "EnergyRecord"
)

file_size_bytes() {
  local p="$1"
  if [[ ! -f "$p" ]]; then
    echo 0
    return
  fi
  wc -c < "$p" | tr -d ' '
}

format_mb() {
  awk -v b="$1" 'BEGIN { printf "%.2f MB", b / 1048576 }'
}

query_ro() {
  local sql="$1"
  sqlite3 -readonly "$DB_PATH" "$sql"
}

HOURLY_CUTOFF=$(query_ro "SELECT date('now', 'localtime', '-${HOURLY_DAYS} days');")
EVENT_CUTOFF_MS=$(query_ro "SELECT (CAST(strftime('%s', 'now', '-${EVENT_DAYS} days') AS INTEGER) * 1000);")

DB_BYTES_BEFORE=$(file_size_bytes "$DB_PATH")
WAL_BYTES_BEFORE=$(file_size_bytes "${DB_PATH}-wal")
FREELIST_PAGES=$(query_ro "PRAGMA freelist_count;")
PAGE_SIZE=$(query_ro "PRAGMA page_size;")
IDX_EXISTS=$(query_ro "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='EnergyHourly_deviceId_date_idx';")

HOURLY_TOTAL=$(query_ro "SELECT COUNT(*) FROM EnergyHourly;")
HOURLY_DELETE_CNT=$(query_ro "SELECT COUNT(*) FROM EnergyHourly WHERE date < '${HOURLY_CUTOFF}';")
EVENT_TOTAL=$(query_ro "SELECT COUNT(*) FROM DashboardEvent;")
EVENT_EXPIRED_CNT=$(query_ro "SELECT COUNT(*) FROM DashboardEvent WHERE timestamp < ${EVENT_CUTOFF_MS};")
EVENT_CAP_EXCESS=0
if [[ "$KEEP_RECENT_EVENTS" -gt 0 ]]; then
  EVENT_CAP_EXCESS=$(query_ro "SELECT COUNT(*) FROM DashboardEvent WHERE timestamp >= ${EVENT_CUTOFF_MS} AND rowid NOT IN (SELECT rowid FROM DashboardEvent ORDER BY timestamp DESC, rowid DESC LIMIT ${KEEP_RECENT_EVENTS});")
fi

echo "=== SQLite Slim Check ==="
echo "Mode:               $( [[ $APPLY -eq 1 ]] && echo 'APPLY' || echo 'DRY-RUN (read-only)' )"
echo "Database:           $DB_PATH ($(format_mb "$DB_BYTES_BEFORE"), wal: $(format_mb "$WAL_BYTES_BEFORE"))"
echo "Freelist pages:     $FREELIST_PAGES (page_size=${PAGE_SIZE})"
echo "Redundant index:    EnergyHourly_deviceId_date_idx present=${IDX_EXISTS}"
echo "EnergyHourly:       total=${HOURLY_TOTAL}, to_delete(< ${HOURLY_CUTOFF})=${HOURLY_DELETE_CNT}"
echo "DashboardEvent:     total=${EVENT_TOTAL}, expired(> ${EVENT_DAYS}d)=${EVENT_EXPIRED_CNT}, cap_excess(keep ${KEEP_RECENT_EVENTS})=${EVENT_CAP_EXCESS}"
echo ""
echo "Core business table counts:"

PRE_COUNTS=()
for tbl in "${BUSINESS_TABLES[@]}"; do
  cnt=$(query_ro "SELECT COUNT(*) FROM \"${tbl}\";")
  PRE_COUNTS+=("$cnt")
  printf "  %-20s %s\n" "$tbl" "$cnt"
done

if [[ $APPLY -eq 0 ]]; then
  echo ""
  echo "Dry-run completed. No changes were made. Pass --apply during a maintenance window to execute."
  exit 0
fi

# ── Safety checks for --apply ───────────────────────────────────────────────

if [[ $FORCE -eq 0 ]]; then
  if command -v systemctl >/dev/null 2>&1; then
    if systemctl is-active --quiet insona-admin.service 2>/dev/null; then
      echo "ERROR: insona-admin.service is currently active. Stop the service first or pass --force." >&2
      exit 1
    fi
  fi
  if command -v lsof >/dev/null 2>&1; then
    if lsof "$DB_PATH" >/dev/null 2>&1; then
      echo "ERROR: $DB_PATH is currently open by another process. Stop the service first or pass --force." >&2
      exit 1
    fi
  elif command -v fuser >/dev/null 2>&1; then
    if fuser "$DB_PATH" >/dev/null 2>&1; then
      echo "ERROR: $DB_PATH is currently open by another process. Stop the service first or pass --force." >&2
      exit 1
    fi
  fi
fi

DB_DIR=$(dirname "$DB_PATH")
mkdir -p "$BACKUP_DIR"

AVAIL_DB_KB=$(df -Pk "$DB_DIR" | awk 'NR==2 {print $4}')
AVAIL_BK_KB=$(df -Pk "$BACKUP_DIR" | awk 'NR==2 {print $4}')
DB_KB=$(( (DB_BYTES_BEFORE + WAL_BYTES_BEFORE + 1023) / 1024 ))
REQUIRED_DB_KB=$DB_KB
if [[ $SKIP_VACUUM -eq 0 ]]; then
  REQUIRED_DB_KB=$(( DB_KB * 2 ))
fi

if [[ "$AVAIL_BK_KB" -lt "$DB_KB" ]]; then
  echo "ERROR: Insufficient disk space in backup dir ($BACKUP_DIR): avail=${AVAIL_BK_KB}KB < required=${DB_KB}KB" >&2
  exit 1
fi
if [[ "$AVAIL_DB_KB" -lt "$REQUIRED_DB_KB" ]]; then
  echo "ERROR: Insufficient disk space in DB dir ($DB_DIR): avail=${AVAIL_DB_KB}KB < required=${REQUIRED_DB_KB}KB" >&2
  exit 1
fi

# ── Step 1: Hot backup & verify backup integrity ────────────────────────────

TIMESTAMP=$(date +%Y%m%d_%H%M%S)
BACKUP_FILE="$BACKUP_DIR/dev.db.pre_slim.${TIMESTAMP}.bak"
echo ""
echo "[1/5] Creating hot backup: $BACKUP_FILE"
sqlite3 "$DB_PATH" ".backup '$BACKUP_FILE'"

BACKUP_CHECK=$(sqlite3 "$BACKUP_FILE" "PRAGMA integrity_check;")
if [[ "$BACKUP_CHECK" != "ok" ]]; then
  echo "ERROR: Backup integrity check failed: $BACKUP_CHECK" >&2
  exit 1
fi
echo "Backup verified OK ($(format_mb "$(file_size_bytes "$BACKUP_FILE")"))."

# ── Step 2: Batched delete of old EnergyHourly ──────────────────────────────

echo "[2/5] Pruning EnergyHourly (date < '${HOURLY_CUTOFF}') in batches of 10000..."
HOURLY_DELETED=0
while true; do
  changed=$(sqlite3 -cmd ".timeout 15000" "$DB_PATH" "DELETE FROM EnergyHourly WHERE rowid IN (SELECT rowid FROM EnergyHourly WHERE date < '${HOURLY_CUTOFF}' LIMIT 10000); SELECT changes();" | tail -n 1 | tr -d '[:space:]')
  changed="${changed:-0}"
  HOURLY_DELETED=$(( HOURLY_DELETED + changed ))
  if [[ "$changed" -lt 10000 ]]; then
    break
  fi
done
echo "Deleted $HOURLY_DELETED EnergyHourly rows."

# ── Step 3: Batched delete of DashboardEvent ────────────────────────────────

echo "[3/5] Pruning DashboardEvent in batches of 10000..."
EVENT_DELETED=0
while true; do
  changed=$(sqlite3 -cmd ".timeout 15000" "$DB_PATH" "DELETE FROM DashboardEvent WHERE rowid IN (SELECT rowid FROM DashboardEvent WHERE timestamp < ${EVENT_CUTOFF_MS} LIMIT 10000); SELECT changes();" | tail -n 1 | tr -d '[:space:]')
  changed="${changed:-0}"
  EVENT_DELETED=$(( EVENT_DELETED + changed ))
  if [[ "$changed" -lt 10000 ]]; then
    break
  fi
done

if [[ "$KEEP_RECENT_EVENTS" -gt 0 ]]; then
  while true; do
    changed=$(sqlite3 -cmd ".timeout 15000" "$DB_PATH" "DELETE FROM DashboardEvent WHERE rowid IN (SELECT rowid FROM DashboardEvent WHERE rowid NOT IN (SELECT rowid FROM DashboardEvent ORDER BY timestamp DESC, rowid DESC LIMIT ${KEEP_RECENT_EVENTS}) LIMIT 10000); SELECT changes();" | tail -n 1 | tr -d '[:space:]')
    changed="${changed:-0}"
    EVENT_DELETED=$(( EVENT_DELETED + changed ))
    if [[ "$changed" -lt 10000 ]]; then
      break
    fi
  done
fi
echo "Deleted $EVENT_DELETED DashboardEvent rows."

# ── Step 4: Drop redundant index & checkpoint / VACUUM ──────────────────────

echo "[4/5] Dropping redundant index and compacting database..."
sqlite3 -cmd ".timeout 15000" "$DB_PATH" "DROP INDEX IF EXISTS EnergyHourly_deviceId_date_idx; PRAGMA wal_checkpoint(TRUNCATE);" >/dev/null

if [[ $SKIP_VACUUM -eq 0 ]]; then
  sqlite3 -cmd ".timeout 15000" "$DB_PATH" "VACUUM;"
fi

INTEGRITY=$(sqlite3 "$DB_PATH" "PRAGMA integrity_check;")
if [[ "$INTEGRITY" != "ok" ]]; then
  echo "ERROR: Post-slim integrity_check failed: $INTEGRITY" >&2
  echo "ROLLBACK COMMAND: cp '$BACKUP_FILE' '$DB_PATH' && rm -f '${DB_PATH}-wal' '${DB_PATH}-shm'" >&2
  exit 1
fi

# ── Step 5: Verify core business table counts unchanged ─────────────────────

echo "[5/5] Verifying all core business table row counts..."
for i in "${!BUSINESS_TABLES[@]}"; do
  tbl="${BUSINESS_TABLES[$i]}"
  pre="${PRE_COUNTS[$i]}"
  post=$(sqlite3 "$DB_PATH" "SELECT COUNT(*) FROM \"${tbl}\";")
  if [[ "$pre" != "$post" ]]; then
    echo "ERROR: Row count mismatch in $tbl (before=$pre, after=$post)!" >&2
    echo "ROLLBACK COMMAND: cp '$BACKUP_FILE' '$DB_PATH' && rm -f '${DB_PATH}-wal' '${DB_PATH}-shm'" >&2
    exit 1
  fi
done

DB_BYTES_AFTER=$(file_size_bytes "$DB_PATH")
echo ""
echo "=== Slimming Complete ==="
echo "Integrity check: $INTEGRITY"
echo "Before size:     $(format_mb "$DB_BYTES_BEFORE")"
echo "After size:      $(format_mb "$DB_BYTES_AFTER")"
echo "Backup saved:    $BACKUP_FILE"
echo "Rollback cmd:    cp '$BACKUP_FILE' '$DB_PATH' && rm -f '${DB_PATH}-wal' '${DB_PATH}-shm'"
