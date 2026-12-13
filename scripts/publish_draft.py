#!/usr/bin/env python3
"""ÀWA Publish Draft Pipeline (Phase 3).

Consumes the curated JSON payload dispatched from /admin.html:
1. Copies approved individual takes and concatenates grouped sequences via ffmpeg
   into assets/shots/<slug>/ and assets/videos/<slug>/.
2. Upserts the project and its shots into js/data.js cleanly.
3. Removes the published draft from admin/drafts/index.json and deletes its
   temporary folder under admin/drafts/<id>/.
4. Moves the source project folder in Google Drive from 00_inbox_processar to
   01_projetos (non-fatal if already moved or credentials missing).
5. Sends a confirmation e-mail via Gmail SMTP.
"""

from __future__ import annotations

import json
import os
import shutil
import smtplib
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from email.message import EmailMessage
from pathlib import Path
from typing import Any

from google.oauth2 import service_account
from googleapiclient.discovery import build

REPO_ROOT = Path(__file__).resolve().parent.parent
DATA_JS_PATH = REPO_ROOT / "js" / "data.js"
DRAFTS_DIR = REPO_ROOT / "admin" / "drafts"
DRAFTS_INDEX_PATH = DRAFTS_DIR / "index.json"

DRIVE_INBOX_ID = os.environ.get("DRIVE_INBOX_ID", "1AiAVYhlr-PGMSvJSA9-Kgx36GgQPASFa")
DRIVE_DONE_ID = os.environ.get("DRIVE_DONE_ID", "1tWlUIgzXVQlwZhU-jRLsM8WrZ60f9siW")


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
    arr_end = end_idx + 2  # include ']'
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


def concat_videos(video_paths: list[Path], out_mp4: Path) -> None:
    if len(video_paths) == 1:
        shutil.copy2(video_paths[0], out_mp4)
        return

    with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False, encoding="utf-8") as tf:
        for vp in video_paths:
            escaped = str(vp.resolve()).replace("'", "'\\''")
            tf.write(f"file '{escaped}'\n")
        list_path = Path(tf.name)

    try:
        # First try lossless stream copy so already-encoded 720p takes don't suffer generation loss
        copy_proc = subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-f",
                "concat",
                "-safe",
                "0",
                "-i",
                str(list_path),
                "-c",
                "copy",
                "-movflags",
                "+faststart",
                str(out_mp4),
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        if copy_proc.returncode == 0 and out_mp4.exists() and 0 < out_mp4.stat().st_size <= 950_000:
            return

        for crf in ("22", "25", "28"):
            proc = subprocess.run(
                [
                    "ffmpeg",
                    "-y",
                    "-f",
                    "concat",
                    "-safe",
                    "0",
                    "-i",
                    str(list_path),
                    "-an",
                    "-c:v",
                    "libx264",
                    "-preset",
                    "medium",
                    "-crf",
                    crf,
                    "-pix_fmt",
                    "yuv420p",
                    "-movflags",
                    "+faststart",
                    str(out_mp4),
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            if proc.returncode == 0 and out_mp4.exists() and out_mp4.stat().st_size <= 850_000:
                return
        if out_mp4.exists() and out_mp4.stat().st_size > 0:
            return
        # Fallback for clips with differing dimensions/FPS: normalize at 720p via filter_complex
        cmd = ["ffmpeg", "-y"]
        filters = []
        for idx, vp in enumerate(video_paths):
            cmd.extend(["-i", str(vp)])
            filters.append(f"[{idx}:v]scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24[v{idx}]")
        concat_inputs = "".join(f"[v{i}]" for i in range(len(video_paths)))
        filters.append(f"{concat_inputs}concat=n={len(video_paths)}:v=1:a=0[outv]")
        cmd.extend(["-filter_complex", ";".join(filters), "-map", "[outv]", "-an", "-c:v", "libx264", "-preset", "medium", "-crf", "24", "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(out_mp4)])
        subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    finally:
        list_path.unlink(missing_ok=True)


def move_drive_folder_to_done(folder_id: str) -> None:
    raw_sa = os.environ.get("GOOGLE_DRIVE_SA_JSON", "").strip()
    if not raw_sa or not folder_id:
        return
    try:
        info = json.loads(raw_sa)
        creds = service_account.Credentials.from_service_account_info(
            info, scopes=["https://www.googleapis.com/auth/drive"]
        )
        service = build("drive", "v3", credentials=creds, cache_discovery=False)
        service.files().update(
            fileId=folder_id,
            addParents=DRIVE_DONE_ID,
            removeParents=DRIVE_INBOX_ID,
            fields="id, parents",
            supportsAllDrives=True,
        ).execute()
        print(f"[drive] moved folder {folder_id} -> 01_projetos ({DRIVE_DONE_ID})")
    except Exception as exc:
        print(f"[warn] Drive folder move skipped ({exc})")


def send_publish_email(project: dict[str, Any], shot_count: int) -> None:
    gmail_user = os.environ.get("GMAIL_USER", "").strip()
    gmail_pass = os.environ.get("GMAIL_APP_PASSWORD", "").replace(" ", "").strip()
    gmail_to = os.environ.get("GMAIL_TO", gmail_user).strip()
    if not gmail_user or not gmail_pass:
        return

    msg = EmailMessage()
    msg["Subject"] = f'[ÀWA Admin] "{project["title"]}" publicado no site!'
    msg["From"] = gmail_user
    msg["To"] = gmail_to
    msg.set_content(
        "\n".join(
            [
                f'O projeto "{project["title"]}" foi publicado com {shot_count} take(s)/sequência(s).',
                "",
                "Página do projeto:",
                f"https://vitorgoncalvesilva-collab.github.io/awa-site/projeto.html?id={project['id']}",
            ]
        )
    )
    try:
        with smtplib.SMTP_SSL("smtp.gmail.com", 465, timeout=20) as smtp:
            smtp.login(gmail_user, gmail_pass)
            smtp.send_message(msg)
    except Exception as exc:
        print(f"[warn] Gmail publish notice skipped ({exc})")


def resolve_categories(payload: dict[str, Any], fallback_proj: dict[str, Any] | None = None) -> list[str]:
    raw: list[Any] = []
    if isinstance(payload.get("categories"), list):
        raw.extend(payload["categories"])
    if payload.get("category"):
        raw.append(payload["category"])
    if not raw and fallback_proj:
        if isinstance(fallback_proj.get("categories"), list):
            raw.extend(fallback_proj["categories"])
        if fallback_proj.get("category"):
            raw.append(fallback_proj["category"])
    out: list[str] = []
    seen: set[str] = set()
    for item in raw:
        clean = str(item or "").strip()
        key = clean.lower()
        if clean and key not in seen:
            seen.add(key)
            out.append(clean)
    return out or ["Publicidade"]


def build_tags(payload: dict[str, Any], extra_tags: list[str]) -> list[str]:
    tags: list[str] = []
    seen = set()
    candidates = [
        *resolve_categories(payload),
        payload.get("title", ""),
        payload.get("client", ""),
        *extra_tags,
    ]
    for c in payload.get("credits") or []:
        for name in str(c.get("name") or "").replace("/", ",").split(","):
            candidates.append(name.strip())
    for raw in candidates:
        clean = str(raw or "").strip().lower()
        if clean and clean not in seen:
            seen.add(clean)
            tags.append(clean)
    return tags


def main() -> int:
    raw_payload = os.environ.get("PAYLOAD_JSON", "").strip()
    if not raw_payload:
        raise RuntimeError("Missing PAYLOAD_JSON environment variable.")
    payload = json.loads(raw_payload)
    proj_id = payload["id"]
    asset_slug = proj_id.replace("-", "_")

    data_src = DATA_JS_PATH.read_text(encoding="utf-8")
    _, _, projects = extract_js_array(data_src, "AWA_PROJECTS")
    _, _, shots = extract_js_array(data_src, "AWA_SHOTS")

    draft_dir = DRAFTS_DIR / proj_id
    draft_json_path = draft_dir / "draft.json"
    is_draft = draft_json_path.exists()
    draft_data = load_json(draft_json_path, {}) if is_draft else {}

    existing_proj = next((p for p in projects if p.get("id") == proj_id), None)
    new_shots: list[dict[str, Any]] = []
    cover_image = (existing_proj or {}).get("coverImage", "")
    cover_video = (existing_proj or {}).get("coverVideo", "")

    if is_draft:
        takes_by_id = {t["id"]: t for t in draft_data.get("takes") or []}
        curation = payload.get("curation") or {}
        selected_ids = list(curation.get("selectedTakeIds") or [])
        sequences = list(curation.get("sequences") or [])

        # Build ordered output items: sequences + standalone selected takes
        items_to_publish: list[dict[str, Any]] = []
        grouped_ids = set()
        for seq in sequences:
            tids = [tid for tid in (seq.get("takeIds") or []) if tid in takes_by_id]
            if len(tids) >= 2:
                grouped_ids.update(tids)
                items_to_publish.append({"kind": "seq", "label": seq.get("label") or "Sequência", "takeIds": tids})

        for tid in selected_ids:
            if tid in takes_by_id and tid not in grouped_ids:
                items_to_publish.append({"kind": "take", "takeIds": [tid]})

        if not items_to_publish:
            raise RuntimeError("No takes or sequences selected for publication.")

        shots_dir = REPO_ROOT / "assets" / "shots" / asset_slug
        videos_dir = REPO_ROOT / "assets" / "videos" / asset_slug
        shots_dir.mkdir(parents=True, exist_ok=True)
        videos_dir.mkdir(parents=True, exist_ok=True)

        next_order = max((int(s.get("addedOrder") or 0) for s in shots), default=1500) + 1
        base_tags = build_tags(payload, [])

        for idx, item in enumerate(items_to_publish, start=1):
            tids = item["takeIds"]
            first_take = takes_by_id[tids[0]]
            file_stem = f"{idx:02d}_{asset_slug}"
            out_jpg_rel = f"assets/shots/{asset_slug}/{file_stem}.jpg"
            out_mp4_rel = f"assets/videos/{asset_slug}/{file_stem}.mp4"
            out_jpg = REPO_ROOT / out_jpg_rel
            out_mp4 = REPO_ROOT / out_mp4_rel

            shutil.copy2(REPO_ROOT / first_take["image"], out_jpg)
            src_videos = [REPO_ROOT / takes_by_id[tid]["video"] for tid in tids]
            concat_videos(src_videos, out_mp4)

            if idx == 1:
                cover_image = out_jpg_rel
                cover_video = out_mp4_rel

            title_text = payload.get("title") or proj_id
            new_shots.append(
                {
                    "id": f"{proj_id}-{idx:02d}",
                    "projectId": proj_id,
                    "title": title_text,
                    "timecode": first_take.get("timecode") or "00:00:00:00",
                    "category": resolve_categories(payload, existing_proj)[0],
                    "categories": resolve_categories(payload, existing_proj),
                    "enquadramento": "Plano Médio",
                    "movimento": "Estático / Movimento",
                    "iluminacao": "Natural / Estúdio",
                    "lente": payload.get("lenses") or "—",
                    "camera": payload.get("camera") or "—",
                    "cor": "Colorido",
                    "image": out_jpg_rel,
                    "video": out_mp4_rel,
                    "aspect": first_take.get("aspect") or "16 / 9",
                    "popularity": 90,
                    "addedOrder": next_order,
                    "youtubeUrl": first_take.get("youtubeUrl") or payload.get("youtubeUrl") or "",
                    "notes": payload.get("logline") or f"Take selecionado de {payload.get('title', proj_id)}.",
                    "tags": base_tags,
                }
            )
            next_order += 1

    proj_obj: dict[str, Any] = dict(existing_proj or {})
    proj_obj.update(
        {
            "id": proj_id,
            "title": payload.get("title") or proj_obj.get("title") or proj_id,
            "category": resolve_categories(payload, proj_obj)[0],
            "categories": resolve_categories(payload, proj_obj),
            "year": payload.get("year") or proj_obj.get("year") or str(datetime.now(timezone.utc).year),
            "client": payload.get("client") or proj_obj.get("client") or "",
            "aspectRatio": payload.get("aspectRatio") or proj_obj.get("aspectRatio") or "16:9 (1920×1080)",
            "camera": payload.get("camera") or proj_obj.get("camera") or "",
            "lenses": payload.get("lenses") or proj_obj.get("lenses") or "",
            "format": proj_obj.get("format") or "Full HD / 4K · Cor",
            "status": ("Publicado" if str(payload.get("status") or "").strip().upper() in {"", "AGUARDANDO CURADORIA"} else payload.get("status")),
            "hidden": bool(payload.get("hidden", False)),
            "youtubeUrl": payload.get("youtubeUrl") or "",
            "logline": payload.get("logline") or "",
            "synopsis": payload.get("synopsis") or "",
            "directorNote": payload.get("directorNote") or "",
            "coverImage": cover_image,
            "coverVideo": cover_video,
            "credits": payload.get("credits") or [],
        }
    )
    if new_shots:
        proj_obj["duration"] = f"{len(new_shots)} Takes & Sequências"
    if payload.get("liveUrl"):
        proj_obj["liveUrl"] = payload["liveUrl"]
    if payload.get("makingOfPool"):
        proj_obj["makingOfPool"] = payload["makingOfPool"]
    else:
        proj_obj.pop("makingOfPool", None)
    if payload.get("makingOf"):
        proj_obj["makingOf"] = payload["makingOf"]
    else:
        proj_obj.pop("makingOf", None)

    if existing_proj:
        projects = [proj_obj if p.get("id") == proj_id else p for p in projects]
    else:
        projects.insert(0, proj_obj)

    if new_shots:
        shots = [s for s in shots if s.get("projectId") != proj_id] + new_shots

    updated_data_js = replace_js_arrays(data_src, projects, shots)
    DATA_JS_PATH.write_text(updated_data_js, encoding="utf-8")

    # Bump data.js cache-busting query param across root HTML files so browsers never serve stale data.js
    import re
    ver_tag = datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
    for html_file in REPO_ROOT.glob("*.html"):
        html_src = html_file.read_text(encoding="utf-8")
        new_html = re.sub(r"js/data\.js(?:\?v=[A-Za-z0-9_.-]+)?", f"js/data.js?v={ver_tag}", html_src)
        if new_html != html_src:
            html_file.write_text(new_html, encoding="utf-8")

    if is_draft:
        index_data = load_json(DRAFTS_INDEX_PATH, {"updatedAt": None, "drafts": []})
        remaining_drafts = [d for d in index_data.get("drafts", []) if d.get("id") != proj_id]
        index_data["drafts"] = remaining_drafts
        index_data["updatedAt"] = datetime.now(timezone.utc).isoformat()
        save_json(DRAFTS_INDEX_PATH, index_data)
        shutil.rmtree(draft_dir, ignore_errors=True)
        folder_id = draft_data.get("driveFolderId", "")
        still_referenced = bool(folder_id) and any(d.get("driveFolderId") == folder_id for d in remaining_drafts)
        if folder_id and not still_referenced:
            move_drive_folder_to_done(folder_id)
        elif still_referenced:
            print(f"[drive] keeping shared folder {folder_id} in 00_inbox_processar until remaining sibling guides finish.")

    send_publish_email(proj_obj, len(new_shots))
    print(f"[published] {proj_id} ({len(new_shots)} new shots)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
