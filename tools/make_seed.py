#!/usr/bin/env python3
"""Generate Supabase seed SQL for Turfland Clinic Schedule from import-data.json.

Usage:
    python3 tools/make_seed.py [--input PATH] [--output DIR] [--max-bytes N]

Defaults (resolved relative to this script, so cwd does not matter):
    --input      ../../goals/turfland-clinic-schedule-website/hidden_files/import-data.json
                 (i.e. ~/workspace/goals/... when the repo is ~/workspace/TurflandClinicSchedule)
    --output     ../supabase/   (directory the seed file(s) are written to)
    --max-bytes  900000

If the seed fits in --max-bytes it is written as a single seed.sql.
Otherwise it is split at statement boundaries into seed-01.sql,
seed-02.sql, ... each independently runnable in order (each wrapped in
its own transaction). Reference data (people/statuses/blocks/...) comes
first, so it lands in seed-01.sql; the 10,987 assignments fill the rest
of seed-01.sql and spill into the following parts.

IDs are deterministic UUIDv5 values derived from natural keys, and every
INSERT has an ON CONFLICT clause, so re-running the seed is safe:
reference tables (people/statuses/rotation_blocks) refresh descriptive
fields, schedule data uses DO NOTHING so editor changes are never
clobbered by a re-seed.

Stale seed.sql / seed-NN.sql files in the output directory are removed
before writing, so an old split never lingers next to a new single file.
"""

import argparse
import json
import re
import sys
import uuid
from collections import Counter, OrderedDict
from pathlib import Path

# Fixed namespace for deterministic UUIDv5s. Changing this changes every
# generated id, so do not change it once the seed has been applied.
NAMESPACE = uuid.uuid5(uuid.NAMESPACE_URL, "https://turfland-clinic-schedule.pages.dev/")

BATCH_SIZE = 500  # rows per INSERT statement

EXPECTED = {
    "people": 53,
    "statuses": 33,
    "assignments": 10987,
    "week_notes": 53,
    "absences_manual": 24,
    "coverage_notes": 415,  # 416 source rows, one duplicate merged (see below)
    "rotation_blocks": 13,
    "rotations": 239,  # 221 block rotations + 18 extra_rotations
    "fm3_blocks": 12,
    "call_schedule": 300,
    "default_patterns": 169,
    "settings": 5,
}


def det_uuid(kind, *parts):
    """Deterministic UUID from a natural key, e.g. det_uuid('person', name)."""
    key = kind + ":" + "|".join("" if p is None else str(p) for p in parts)
    return str(uuid.uuid5(NAMESPACE, key))


def sql_str(value):
    if value is None:
        return "NULL"
    text = str(value).replace("\x00", "")
    return "'" + text.replace("'", "''") + "'"


def sql_bool(value):
    if value is None:
        return "NULL"
    return "true" if value else "false"


def sql_int(value):
    if value is None:
        return "NULL"
    return str(int(value))


def sql_uuid(value):
    if value is None:
        return "NULL"
    return "'" + str(value) + "'::uuid"


def sql_date(value):
    if value is None:
        return "NULL"
    return "'" + str(value) + "'::date"


def sql_text_array(values):
    if not values:
        return "'{}'::text[]"
    return "ARRAY[" + ", ".join(sql_str(v) for v in values) + "]::text[]"


def sql_jsonb(value):
    return sql_str(json.dumps(value, ensure_ascii=False)) + "::jsonb"


def insert_statements(table, columns, rows, conflict_clause):
    """Yield (statement_text, row_count) batched multi-row INSERTs."""
    col_sql = ", ".join(columns)
    for start in range(0, len(rows), BATCH_SIZE):
        batch = rows[start : start + BATCH_SIZE]
        values = ",\n".join("  (" + ", ".join(row) + ")" for row in batch)
        stmt = (
            f"-- {table}: {len(batch)} rows\n"
            f"insert into public.{table} ({col_sql}) values\n"
            f"{values}\n"
            f"{conflict_clause};\n"
        )
        yield stmt, len(batch)


def occurrence_ids(kind, keys):
    """Deterministic ids for rows whose natural key may repeat.

    The nth row sharing a natural key gets suffix '#n' (first gets none),
    so exact duplicates (e.g. two 'Pending' call entries on one date)
    still get distinct, stable ids.
    """
    seen = Counter()
    ids = []
    for key in keys:
        seen[key] += 1
        suffix = "" if seen[key] == 1 else f"#{seen[key]}"
        ids.append(det_uuid(kind, key + suffix))
    return ids


def build_statements(data):
    """Return (statements, counts) where statements is a list of
    (table, statement_text, row_count) in FK-safe order."""
    statements = []
    counts = {}

    def add(table, columns, rows, conflict_clause):
        counts[table] = counts.get(table, 0) + len(rows)
        for stmt, n in insert_statements(table, columns, rows, conflict_clause):
            statements.append((table, stmt, n))

    people = data["people"]
    statuses = data["statuses"]
    blocks = data["rotation_blocks"]

    person_id = {p["display_name"]: det_uuid("person", p["display_name"]) for p in people}
    status_id = {s["name"]: det_uuid("status", s["name"]) for s in statuses}
    block_id = {b["label"]: det_uuid("rotation_block", b["label"]) for b in blocks}

    def pid(name):
        if name is None:
            return None
        if name not in person_id:
            raise ValueError(f"unresolved person name: {name!r}")
        return person_id[name]

    def sid(name):
        if name not in status_id:
            raise ValueError(f"unresolved status name: {name!r}")
        return status_id[name]

    def bid(label):
        if label is None:
            return None
        if label not in block_id:
            raise ValueError(f"unresolved rotation block label: {label!r}")
        return block_id[label]

    # ---------------------------------------------------------- people
    add(
        "people",
        ["id", "display_name", "sort_name", "type", "team", "team_raw",
         "pgy", "start_date", "end_date", "sort_order", "active"],
        [
            [
                sql_uuid(person_id[p["display_name"]]),
                sql_str(p["display_name"]),
                sql_str(p.get("sort_name")),
                sql_str(p.get("type")),
                sql_str(p.get("team")),
                sql_str(p.get("team_raw")),
                sql_int(p.get("pgy")),
                sql_date(p.get("start_date")),
                sql_date(p.get("end_date")),
                sql_int(p.get("sort_order")),
                sql_bool(p.get("active", True)),
            ]
            for p in people
        ],
        "on conflict (id) do update set "
        "display_name = excluded.display_name, sort_name = excluded.sort_name, "
        "type = excluded.type, team = excluded.team, team_raw = excluded.team_raw, "
        "pgy = excluded.pgy, start_date = excluded.start_date, "
        "end_date = excluded.end_date, sort_order = excluded.sort_order",
    )

    # -------------------------------------------------------- statuses
    add(
        "statuses",
        ["id", "name", "category", "components", "counts_in_clinic_total",
         "is_absence", "color", "sort_order", "active"],
        [
            [
                sql_uuid(status_id[s["name"]]),
                sql_str(s["name"]),
                sql_str(s.get("category")),
                sql_text_array(s.get("components") or []),
                sql_bool(s.get("counts_in_clinic_total", False)),
                sql_bool(s.get("is_absence", False)),
                sql_str(s.get("color")),
                sql_int(s.get("sort_order")),
                sql_bool(s.get("active", True)),
            ]
            for s in statuses
        ],
        "on conflict (id) do update set "
        "name = excluded.name, category = excluded.category, "
        "components = excluded.components, "
        "counts_in_clinic_total = excluded.counts_in_clinic_total, "
        "is_absence = excluded.is_absence, color = excluded.color, "
        "sort_order = excluded.sort_order",
    )

    # -------------------------------------------------- rotation_blocks
    add(
        "rotation_blocks",
        ["id", "label", "header", "start_date", "end_date"],
        [
            [
                sql_uuid(block_id[b["label"]]),
                sql_str(b["label"]),
                sql_str(b.get("header")),
                sql_date(b.get("start_date")),
                sql_date(b.get("end_date")),
            ]
            for b in blocks
        ],
        "on conflict (id) do update set "
        "label = excluded.label, header = excluded.header, "
        "start_date = excluded.start_date, end_date = excluded.end_date",
    )

    # -------------------------------------------------------- settings
    src_settings = data.get("settings") or {}
    settings_rows = [
        ("outages_url", src_settings.get("outages_url") or "https://bit.ly/dfcmCoverageFY27"),
        ("site_title", src_settings.get("site_title") or "Turfland Clinic Schedule"),
        ("academic_year_start", src_settings.get("academic_year_start")),
        ("academic_year_end", src_settings.get("academic_year_end")),
        ("holidays", json.dumps(data.get("holidays") or [], ensure_ascii=False)),
    ]
    add(
        "settings",
        ["key", "value"],
        [[sql_str(k), sql_str(v)] for k, v in settings_rows],
        "on conflict (key) do nothing",
    )

    # ------------------------------------------------------ week_notes
    add(
        "week_notes",
        ["week_start", "clinic_notes", "residents_notes", "half_day_notes", "stray_notes"],
        [
            [
                sql_date(w["week_start"]),
                sql_str(w.get("clinic_notes")),
                sql_str(w.get("residents_notes")),
                sql_jsonb(w.get("half_day_notes") or []),
                sql_jsonb(w.get("stray_notes") or []),
            ]
            for w in data["week_notes"]
        ],
        "on conflict (week_start) do nothing",
    )

    # ------------------------------------------------- absences_manual
    manual = data["absences_manual"]
    manual_ids = occurrence_ids(
        "absence_manual",
        [
            "|".join(str(x) for x in (r.get("week_start"), r.get("display_name"),
                                      r.get("dates_text"), r.get("sort_order")))
            for r in manual
        ],
    )
    add(
        "absences_manual",
        ["id", "week_start", "display_name", "dates_text", "note",
         "coverage_text", "sort_order"],
        [
            [
                sql_uuid(manual_ids[i]),
                sql_date(r.get("week_start")),
                sql_str(r.get("display_name")),
                sql_str(r.get("dates_text")),
                sql_str(r.get("note")),
                sql_str(r.get("coverage_text")),
                sql_int(r.get("sort_order")),
            ]
            for i, r in enumerate(manual)
        ],
        "on conflict (id) do nothing",
    )

    # -------------------------------------------------- coverage_notes
    # Source has 416 rows with ONE duplicate (person, week_start):
    # Marks / 2026-07-13 appears twice. Merge duplicates into a single
    # row, joining each text field with '; ' (skipping nulls/dupes).
    merged = OrderedDict()
    merged_dupes = []
    for r in data["coverage_notes"]:
        key = (r["person"], r["week_start"])
        if key not in merged:
            merged[key] = dict(r)
        else:
            merged_dupes.append(key)
            existing = merged[key]
            for field in ("coverage_text", "note_override", "dates_text"):
                parts = []
                for value in (existing.get(field), r.get(field)):
                    if value and value not in parts:
                        parts.append(value)
                existing[field] = "; ".join(parts) if parts else None
    for person, week in merged_dupes:
        row = merged[(person, week)]
        print(
            f"coverage_notes: merged duplicate ({person}, {week}) into one row: "
            f"coverage_text={row.get('coverage_text')!r} "
            f"note_override={row.get('note_override')!r} "
            f"dates_text={row.get('dates_text')!r}"
        )
    add(
        "coverage_notes",
        ["person_id", "week_start", "coverage_text", "note_override", "dates_text"],
        [
            [
                sql_uuid(pid(r["person"])),
                sql_date(r["week_start"]),
                sql_str(r.get("coverage_text")),
                sql_str(r.get("note_override")),
                sql_str(r.get("dates_text")),
            ]
            for r in merged.values()
        ],
        "on conflict (person_id, week_start) do nothing",
    )

    # ------------------------------------------------------- rotations
    rotation_rows = []
    for r in data["rotations"]:
        rotation_rows.append((r, "block", pid(r.get("person"))))
    for r in data.get("extra_rotations") or []:
        # Extra rows (Psych/AI-M4/Sports) have no resolved person.
        rotation_rows.append((r, "extra", None))
    rotation_ids = occurrence_ids(
        "rotation",
        [
            "|".join(str(x) for x in (kind, r.get("person") or r.get("person_raw"),
                                      r.get("block"), r.get("rotation_text")))
            for r, kind, _ in rotation_rows
        ],
    )
    add(
        "rotations",
        ["id", "person_id", "person_raw", "block_id", "rotation_text", "kind"],
        [
            [
                sql_uuid(rotation_ids[i]),
                sql_uuid(person),
                sql_str(r.get("person_raw")),
                sql_uuid(bid(r.get("block"))),
                sql_str(r.get("rotation_text")),
                sql_str(kind),
            ]
            for i, (r, kind, person) in enumerate(rotation_rows)
        ],
        "on conflict (id) do nothing",
    )

    # ------------------------------------------------------ fm3_blocks
    fm3 = data["fm3_blocks"]
    fm3_ids = occurrence_ids(
        "fm3_block",
        [
            "|".join(str(x) for x in (r.get("label"), r.get("person_raw"),
                                      r.get("start_date")))
            for r in fm3
        ],
    )
    add(
        "fm3_blocks",
        ["id", "label", "block_id", "start_date", "end_date", "person_id", "person_raw"],
        [
            [
                sql_uuid(fm3_ids[i]),
                sql_str(r.get("label")),
                sql_uuid(bid(r.get("block"))),
                sql_date(r.get("start_date")),
                sql_date(r.get("end_date")),
                sql_uuid(pid(r.get("person"))),
                sql_str(r.get("person_raw")),
            ]
            for i, r in enumerate(fm3)
        ],
        "on conflict (id) do nothing",
    )

    # ---------------------------------------------------- call_schedule
    call = data["call_schedule"]
    call_ids = occurrence_ids(
        "call_schedule",
        [
            "|".join(str(x) for x in (r.get("kind"), r.get("date"),
                                      r.get("person_raw")))
            for r in call
        ],
    )
    add(
        "call_schedule",
        ["id", "kind", "date", "person_id", "person_raw"],
        [
            [
                sql_uuid(call_ids[i]),
                sql_str(r.get("kind")),
                sql_date(r.get("date")),
                sql_uuid(pid(r.get("person"))),  # null when unresolved (e.g. Pending)
                sql_str(r.get("person_raw")),
            ]
            for i, r in enumerate(call)
        ],
        "on conflict (id) do nothing",
    )

    # ------------------------------------------------- default_patterns
    add(
        "default_patterns",
        ["person_id", "weekday", "half", "status_id"],
        [
            [
                sql_uuid(pid(r["person"])),
                sql_int(r["weekday"]),
                sql_str(r["half"]),
                sql_uuid(sid(r["status"])),
            ]
            for r in data["default_patterns"]
        ],
        "on conflict (person_id, weekday, half) do nothing",
    )

    # ----------------------------------------------------- assignments
    # Last: largest table, splits across seed parts after reference data.
    add(
        "assignments",
        ["person_id", "date", "half", "status_id", "note", "source"],
        [
            [
                sql_uuid(pid(r["person"])),
                sql_date(r["date"]),
                sql_str(r["half"]),
                sql_uuid(sid(r["status"])),
                sql_str(r.get("note")),
                sql_str(r.get("source") or "import"),
            ]
            for r in data["assignments"]
        ],
        "on conflict (person_id, date, half) do nothing",
    )

    return statements, counts


def pack_parts(statements, max_bytes):
    """Pack statements into parts of at most max_bytes (UTF-8), splitting
    only at statement boundaries. Returns a list of parts, each a list of
    (table, statement_text, row_count)."""
    # Reserve room for the per-part header/footer.
    budget = max_bytes - 1024
    parts = []
    current = []
    current_bytes = 0
    for table, stmt, n in statements:
        stmt_bytes = len(stmt.encode("utf-8")) + 1  # + blank line between statements
        if current and current_bytes + stmt_bytes > budget:
            parts.append(current)
            current = []
            current_bytes = 0
        current.append((table, stmt, n))
        current_bytes += stmt_bytes
    if current:
        parts.append(current)
    return parts


def render_part(part, index, total_parts, source_name):
    if total_parts == 1:
        title = "Turfland Clinic Schedule — seed data (single file)"
        order_note = "Run after supabase/schema.sql."
    else:
        title = f"Turfland Clinic Schedule — seed data, part {index} of {total_parts}"
        order_note = (
            "Run after supabase/schema.sql, in part order "
            f"(seed-01.sql .. seed-{total_parts:02d}.sql). "
            "Each part is independently runnable in its own transaction; "
            "re-running any part is safe (ON CONFLICT clauses)."
        )
    header = (
        f"-- {title}\n"
        f"-- Generated by tools/make_seed.py from {source_name}. Do not edit by hand.\n"
        f"-- {order_note}\n"
        "\n"
        "begin;\n"
        "\n"
    )
    body = "\n".join(stmt for _, stmt, _ in part)
    return header + body + "\ncommit;\n"


def main(argv=None):
    script_dir = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--input",
        type=Path,
        default=script_dir / ".." / ".." / "goals"
        / "turfland-clinic-schedule-website" / "hidden_files" / "import-data.json",
        help="path to import-data.json",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=script_dir / ".." / "supabase",
        help="directory to write seed.sql / seed-NN.sql into",
    )
    parser.add_argument(
        "--max-bytes",
        type=int,
        default=900_000,
        help="max size per seed file before splitting (default 900000)",
    )
    args = parser.parse_args(argv)

    input_path = args.input.resolve()
    output_dir = args.output.resolve()
    if not input_path.is_file():
        print(f"error: input not found: {input_path}", file=sys.stderr)
        return 1
    output_dir.mkdir(parents=True, exist_ok=True)

    data = json.loads(input_path.read_text(encoding="utf-8"))
    statements, counts = build_statements(data)

    print(f"input: {input_path}")
    for table in EXPECTED:
        got = counts.get(table, 0)
        print(f"  {table}: {got} rows (expected {EXPECTED[table]})")
        assert got == EXPECTED[table], f"{table}: got {got}, expected {EXPECTED[table]}"
    total_rows = sum(counts.values())
    print(f"  total: {total_rows} rows")

    parts = pack_parts(statements, args.max_bytes)
    total_parts = len(parts)

    # Remove stale seed outputs so an old split/single never lingers.
    for stale in output_dir.iterdir():
        if stale.is_file() and re.fullmatch(r"seed(-\d+)?\.sql", stale.name):
            stale.unlink()

    for i, part in enumerate(parts, start=1):
        name = "seed.sql" if total_parts == 1 else f"seed-{i:02d}.sql"
        text = render_part(part, i, total_parts, input_path.name)
        path = output_dir / name
        path.write_text(text, encoding="utf-8")
        per_table = Counter()
        for table, _, n in part:
            per_table[table] += n
        breakdown = ", ".join(f"{t}={n}" for t, n in per_table.items())
        print(f"{name}: {path.stat().st_size} bytes, {sum(per_table.values())} rows ({breakdown})")

    return 0


if __name__ == "__main__":
    sys.exit(main())
