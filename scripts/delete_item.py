#!/usr/bin/env python3
"""ÀWA Delete Item Pipeline.

Safely deletes either:
- a Guide/draft (`kind: "draft"`): removes from admin/drafts/index.json and deletes admin/drafts/<id>/
- a published project (`kind: "project"`): removes from AWA_PROJECTS and AWA_SHOTS in js/data.js,
  deletes assets/shots/<slug>/ and assets/videos/<slug>/, and bumps data.js?v= in *.html.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
DATA_JS_PATH = REPO_ROOT / "js" / "data.js"
DRAFTS_DIR = REPO_ROOT / "admin" / "drafts"
DRAFTS_INDEX_PATH = DRAFTS_DIR / "index.json"


def load_json(path: Path, default: Any) -> Any:
    if not path.exists():
        return default
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def save_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")


def extract_js_array(src: str, var_name: str) -> tuple[int, int, list[dict[str, Any]]]:
    marker = f"window.{var_name} = "
    start_idx = src.find(marker)
    if start_idx == -1:
        raise RuntimeError(f"Could not find {marker} in js/data.js")
    arr_start = src.find("[", start_idx)
    end_idx = src.find("\n];", arr_start)
    if end_idx == -1:
        raise RuntimeError(f"Could not find closing '];' for {var_name} in js/data.js")
    arr_end = end_idx + 2
    raw_js = src[arr_start:arr_end]
    try:
        parsed = json.loads(raw_js)
    except json.JSONDecodeError:
        res = subprocess.run(
            [
                "node",
                "-e",
                "const fs=require('fs');const s=fs.readFileSync(0,'utf8');process.stdout.write(JSON.stringify(eval('('+s+')')));",
            ],
            input=raw_js,
            text=True,
            capture_output=True,
            check=True,
        )
        parsed = json.loads(res.stdout)
    return arr_start, arr_end, parsed


def replace_js_arrays(src: str, projects: list[dict[str, Any]], shots: list[dict[str, Any]]) -> str:
    p_start, p_end, _ = extract_js_array(src, "AWA_PROJECTS")
    projects_json = json.dumps(projects, ensure_ascii=False, indent=2)
    updated = src[:p_start] + projects_json + src[p_end:]

    s_start, s_end, _ = extract_js_array(updated, "AWA_SHOTS")
    shots_json = json.dumps(shots, ensure_ascii=False, indent=2)
    return updated[:s_start] + shots_json + updated[s_end:]


def delete_draft(item_id: str) -> None:
    index_data = load_json(DRAFTS_INDEX_PATH, {"updatedAt": None, "drafts": []})
    before = len(index_data.get("drafts", []))
    index_data["drafts"] = [d for d in index_data.get("drafts", []) if d.get("id") != item_id]
    index_data["updatedAt"] = datetime.now(timezone.utc).isoformat()
    save_json(DRAFTS_INDEX_PATH, index_data)
    shutil.rmtree(DRAFTS_DIR / item_id, ignore_errors=True)
    after = len(index_data["drafts"])
    print(f"[deleted draft] {item_id} ({before} -> {after} drafts)")


def delete_project(item_id: str) -> None:
    data_src = DATA_JS_PATH.read_text(encoding="utf-8")
    _, _, projects = extract_js_array(data_src, "AWA_PROJECTS")
    _, _, shots = extract_js_array(data_src, "AWA_SHOTS")

    new_projects = [p for p in projects if p.get("id") != item_id]
    new_shots = [s for s in shots if s.get("projectId") != item_id]
    updated_data_js = replace_js_arrays(data_src, new_projects, new_shots)
    DATA_JS_PATH.write_text(updated_data_js, encoding="utf-8")

    asset_slug = item_id.replace("-", "_")
    shutil.rmtree(REPO_ROOT / "assets" / "shots" / asset_slug, ignore_errors=True)
    shutil.rmtree(REPO_ROOT / "assets" / "videos" / asset_slug, ignore_errors=True)

    ver_tag = datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
    for html_file in REPO_ROOT.glob("*.html"):
        html_src = html_file.read_text(encoding="utf-8")
        new_html = re.sub(r"js/data\.js(?:\?v=[A-Za-z0-9_.-]+)?", f"js/data.js?v={ver_tag}", html_src)
        if new_html != html_src:
            html_file.write_text(new_html, encoding="utf-8")

    print(f"[deleted project] {item_id} (projects {len(projects)} -> {len(new_projects)}, shots {len(shots)} -> {len(new_shots)})")


def main() -> int:
    raw_payload = os.environ.get("PAYLOAD_JSON", "").strip()
    if not raw_payload:
        raise RuntimeError("Missing PAYLOAD_JSON environment variable.")
    payload = json.loads(raw_payload)
    kind = str(payload.get("kind") or "").strip().lower()
    item_id = str(payload.get("id") or "").strip()
    if not item_id:
        raise RuntimeError("Missing item id.")

    if kind == "draft":
        delete_draft(item_id)
    elif kind == "project":
        delete_project(item_id)
    else:
        raise RuntimeError(f"Unsupported delete kind: {kind}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
