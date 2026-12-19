#!/usr/bin/env python3
"""SpeakSlow 歷史學習與確定性詞庫管理工具 (Step 1).

用途：
- recent: 檢視最近轉錄紀錄，自動標記常見同音可疑詞
- add:    冪等新增錯字替換條目至 SQLite dictionary 表
- list:   檢視啟用中的詞庫條目
"""
import argparse
import os
import re
import sqlite3
import sys

DEFAULT_DB_PATH = os.path.expanduser(
    "~/Library/Application Support/聲聲慢/transcriptions.db"
)

SUSPECT_PATTERNS = [
    ("城市語言", "程式語言"),
    ("讀讀list", "todo list"),
    ("讀讀 list", "todo list"),
    ("讀讀", "todo"),
    ("專欄", "專案"),
    ("磚暗", "專案"),
    ("開座", "開做"),
    ("對話匡", "對話框"),
    ("巴格", "bug"),
    ("恩特", "Enter"),
    ("和解？", "何解？"),
]


def connect_db(db_path: str) -> sqlite3.Connection:
    if not os.path.exists(db_path):
        print(f"ERROR: SpeakSlow DB not found: {db_path}", file=sys.stderr)
        sys.exit(1)
    return sqlite3.connect(db_path)


def cmd_list(args) -> int:
    con = connect_db(args.db)
    rows = con.execute(
        "SELECT id, original, replacement, category, enabled "
        "FROM dictionary ORDER BY id DESC LIMIT ?",
        (args.limit,),
    ).fetchall()
    total = con.execute("SELECT COUNT(*) FROM dictionary WHERE enabled = 1").fetchone()[0]
    print(f"啟用詞庫總數: {total}（顯示最新 {len(rows)} 筆）")
    for row_id, orig, repl, cat, enabled in rows:
        flag = "ON" if enabled else "OFF"
        print(f"  [{row_id}] ({flag}|{cat or '-'}) {orig} -> {repl}")
    return 0


def cmd_add(args) -> int:
    con = connect_db(args.db)
    existing = con.execute(
        "SELECT id, replacement FROM dictionary WHERE original = ?",
        (args.original,),
    ).fetchone()
    if existing:
        row_id, old_repl = existing
        if old_repl == args.replacement:
            print(f"SKIP (已存在): [{row_id}] {args.original} -> {args.replacement}")
            return 0
        con.execute(
            "UPDATE dictionary SET replacement = ?, category = ?, enabled = 1 WHERE id = ?",
            (args.replacement, args.category, row_id),
        )
        con.commit()
        print(f"UPDATED: [{row_id}] {args.original}: {old_repl} -> {args.replacement}")
        return 0

    cur = con.execute(
        "INSERT INTO dictionary (original, replacement, category, enabled) VALUES (?, ?, ?, 1)",
        (args.original, args.replacement, args.category),
    )
    con.commit()
    print(f"ADDED: [{cur.lastrowid}] ({args.category}) {args.original} -> {args.replacement}")
    return 0


def cmd_recent(args) -> int:
    con = connect_db(args.db)
    cols = [r[1] for r in con.execute("PRAGMA table_info(transcriptions)").fetchall()]
    text_col = "text" if "text" in cols else ("content" if "content" in cols else None)
    if not text_col:
        print(f"ERROR: transcriptions table has unexpected columns: {cols}", file=sys.stderr)
        return 1
    rows = con.execute(
        f"SELECT id, {text_col} FROM transcriptions ORDER BY id DESC LIMIT ?",
        (args.limit,),
    ).fetchall()
    print(f"最近 {len(rows)} 筆轉錄紀錄掃描：")
    flagged = 0
    for row_id, content in rows:
        s = (content or "").strip().replace("\n", " ")
        hits = [f"{bad}->{good}" for bad, good in SUSPECT_PATTERNS if bad in s]
        preview = s[:60] + ("..." if len(s) > 60 else "")
        if hits:
            flagged += 1
            print(f"  [!] #{row_id} ({', '.join(hits)}) | {preview}")
        elif args.all:
            print(f"  [ ] #{row_id} | {preview}")
    if flagged == 0:
        print("  (無命中已知同音可疑詞)")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="SpeakSlow 歷史學習與詞庫 CLI")
    parser.add_argument("--db", default=DEFAULT_DB_PATH, help="SQLite DB 路徑")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_list = sub.add_parser("list", help="列出詞庫條目")
    p_list.add_argument("--limit", type=int, default=30)
    p_list.set_defaults(func=cmd_list)

    p_add = sub.add_parser("add", help="新增或更新單筆錯字替換")
    p_add.add_argument("original", help="辨識錯誤詞")
    p_add.add_argument("replacement", help="正確替換詞")
    p_add.add_argument("--category", default="錯字", help="分類標籤")
    p_add.set_defaults(func=cmd_add)

    p_recent = sub.add_parser("recent", help="掃描近期轉錄紀錄找出可疑錯字")
    p_recent.add_argument("--limit", type=int, default=30)
    p_recent.add_argument("--all", action="store_true", help="同時顯示未命中的紀錄")
    p_recent.set_defaults(func=cmd_recent)

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
