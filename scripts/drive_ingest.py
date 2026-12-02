#!/usr/bin/env python3
"""ÀWA Drive Ingest Pipeline (Phase 2).

Reads project folders from Google Drive (00_inbox_processar), slices 100% of
detected takes using PySceneDetect + ffmpeg, extracts structured metadata from
credits/docs/images via Gemini 2.5 Flash, updates admin/drafts/index.json and
admin/ai_usage.json, backs up draft metadata to 04_site_assets, and sends a
Gmail notification when new guides are ready for review in /admin.html.
"""

from __future__ import annotations

import base64
import io
import json
import mimetypes
import os
import re
import shutil
import smtplib
import subprocess
import sys
import tempfile
import unicodedata
import zipfile
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from email.message import EmailMessage
from pathlib import Path
from typing import Any

import requests
from google.oauth2 import service_account
from googleapiclient.discovery import build
from googleapiclient.http import MediaFileUpload, MediaIoBaseDownload
from scenedetect import AdaptiveDetector, ContentDetector, SceneManager, open_video

REPO_ROOT = Path(__file__).resolve().parent.parent
DRAFTS_DIR = REPO_ROOT / "admin" / "drafts"
DRAFTS_INDEX_PATH = DRAFTS_DIR / "index.json"
AI_USAGE_PATH = REPO_ROOT / "admin" / "ai_usage.json"

DRIVE_INBOX_ID = os.environ.get("DRIVE_INBOX_ID", "1AiAVYhlr-PGMSvJSA9-Kgx36GgQPASFa")
DRIVE_ASSETS_ID = os.environ.get("DRIVE_ASSETS_ID", "1nU7vVM1fh_k19jxIqJ7xzVlqtpaGV5PT")

VIDEO_EXTS = {".mp4", ".mov", ".m4v", ".mkv", ".webm", ".avi"}
IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp"}
TEXT_EXTS = {".txt", ".md", ".csv", ".json"}
DOC_EXTS = {".pdf", ".docx"}

GEMINI_MODEL = "gemini-2.5-flash"
# Pricing per 1M tokens (USD) for Gemini 2.5 Flash
GEMINI_INPUT_USD_PER_M = 0.30
GEMINI_OUTPUT_USD_PER_M = 2.50


def slugify(text: str) -> str:
    """Normalizes a folder or project name into a lowercase URL-safe slug."""
    norm = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode("ascii")
    slug = re.sub(r"[^a-z0-9]+", "-", norm.lower()).strip("-")
    return slug or f"projeto-{int(datetime.now(timezone.utc).timestamp())}"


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


def build_drive_service() -> Any:
    raw_sa = os.environ.get("GOOGLE_DRIVE_SA_JSON", "").strip()
    if not raw_sa:
        raise RuntimeError("Missing GOOGLE_DRIVE_SA_JSON environment variable.")
    info = json.loads(raw_sa)
    creds = service_account.Credentials.from_service_account_info(
        info, scopes=["https://www.googleapis.com/auth/drive"]
    )
    return build("drive", "v3", credentials=creds, cache_discovery=False)


def list_drive_children(service: Any, folder_id: str) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    page_token: str | None = None
    while True:
        resp = (
            service.files()
            .list(
                q=f"'{folder_id}' in parents and trashed = false",
                fields="nextPageToken, files(id, name, mimeType, size)",
                pageToken=page_token,
                supportsAllDrives=True,
                includeItemsFromAllDrives=True,
            )
            .execute()
        )
        items.extend(resp.get("files", []))
        page_token = resp.get("nextPageToken")
        if not page_token:
            break
    return items


def download_drive_file(service: Any, file_item: dict[str, Any], dest_dir: Path) -> Path:
    mime = file_item.get("mimeType", "")
    name = file_item["name"]
    file_id = file_item["id"]

    if mime == "application/vnd.google-apps.document":
        out_path = dest_dir / f"{name}.txt"
        request = service.files().export_media(fileId=file_id, mimeType="text/plain")
    elif mime == "application/vnd.google-apps.spreadsheet":
        out_path = dest_dir / f"{name}.csv"
        request = service.files().export_media(fileId=file_id, mimeType="text/csv")
    else:
        out_path = dest_dir / name
        request = service.files().get_media(fileId=file_id, supportsAllDrives=True)

    fh = io.FileIO(out_path, "wb")
    downloader = MediaIoBaseDownload(fh, request)
    done = False
    while not done:
        _, done = downloader.next_chunk()
    fh.close()
    return out_path


def extract_docx_text(path: Path) -> str:
    try:
        with zipfile.ZipFile(path) as zf:
            xml_bytes = zf.read("word/document.xml")
        root = ET.fromstring(xml_bytes)
        texts = [el.text for el in root.iter() if el.tag.endswith("}t") and el.text]
        return "\n".join(texts)
    except Exception:
        return ""


def parse_fps(rate_str: str) -> float:
    try:
        if "/" in rate_str:
            num, den = rate_str.split("/", 1)
            val = float(num) / float(den)
        else:
            val = float(rate_str)
        return val if 1.0 <= val <= 240.0 else 24.0
    except Exception:
        return 24.0


def probe_video(video_path: Path) -> dict[str, Any]:
    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,duration,r_frame_rate,avg_frame_rate",
        "-show_entries",
        "format=duration",
        "-of",
        "json",
        str(video_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=True)
    data = json.loads(res.stdout)
    stream = (data.get("streams") or [{}])[0]
    fmt = data.get("format") or {}
    width = int(stream.get("width") or 1920)
    height = int(stream.get("height") or 1080)
    duration = float(stream.get("duration") or fmt.get("duration") or 0.0)
    fps = parse_fps(stream.get("avg_frame_rate") or stream.get("r_frame_rate") or "24")
    return {"width": width, "height": height, "duration": duration, "fps": fps}


def detect_all_scenes(video_path: Path, duration: float) -> list[tuple[float, float]]:
    """Detects 100% of cuts with PySceneDetect without discarding any take."""
    video = open_video(str(video_path))
    scene_manager = SceneManager()
    scene_manager.add_detector(AdaptiveDetector(adaptive_threshold=2.2, min_scene_len=8))
    scene_manager.detect_scenes(video)
    scenes = scene_manager.get_scene_list()

    if not scenes:
        video = open_video(str(video_path))
        scene_manager = SceneManager()
        scene_manager.add_detector(ContentDetector(threshold=22.0, min_scene_len=8))
        scene_manager.detect_scenes(video)
        scenes = scene_manager.get_scene_list()

    if not scenes:
        return [(0.0, max(duration, 1.0))]

    return [(s[0].get_seconds(), s[1].get_seconds()) for s in scenes]


def encode_take_preview(
    video_path: Path,
    start_s: float,
    end_s: float,
    out_mp4: Path,
    out_jpg: Path,
    is_vertical: bool,
    fps: float = 24.0,
) -> None:
    raw_dur = max(0.4, end_s - start_s)
    frame_sec = 1.0 / max(fps, 12.0)
    # Trim 2 frames from both boundaries so adjacent shot frames never bleed in
    inset = min(2.0 * frame_sec, raw_dur * 0.14)
    safe_start = start_s + inset
    safe_end = max(safe_start + 0.35, end_s - inset)
    clip_dur = safe_end - safe_start
    mid_s = safe_start + min(clip_dur * 0.45, 1.5)
    scale_filter = "scale=480:-2" if is_vertical else "scale=-2:480"

    jpg_pre = max(0.0, mid_s - 1.5)
    jpg_fine = mid_s - jpg_pre
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-ss",
            f"{jpg_pre:.3f}",
            "-i",
            str(video_path),
            "-ss",
            f"{jpg_fine:.3f}",
            "-frames:v",
            "1",
            "-vf",
            scale_filter,
            "-q:v",
            "4",
            str(out_jpg),
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=True,
    )

    # Hybrid accurate seek: fast jump before -i, frame-accurate decode after -i
    pre_seek = max(0.0, safe_start - 2.5)
    fine_seek = safe_start - pre_seek
    for crf in ("28", "32", "36"):
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-ss",
                f"{pre_seek:.3f}",
                "-i",
                str(video_path),
                "-ss",
                f"{fine_seek:.3f}",
                "-t",
                f"{clip_dur:.3f}",
                "-an",
                "-vf",
                scale_filter,
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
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
            check=True,
        )
        if out_mp4.stat().st_size <= 490_000:
            break


def format_tc(seconds: float) -> str:
    total = int(max(0, seconds))
    h = total // 3600
    m = (total % 3600) // 60
    s = total % 60
    return f"{h:02d}:{m:02d}:{s:02d}:00"


def parse_text_metadata_fallback(text_blobs: list[str]) -> dict[str, Any]:
    """Extracts basic credits, cameras, and lenses from plain text if Gemini is unavailable."""
    joined = "\n".join(text_blobs)
    lines = [ln.strip().lstrip("\ufeff") for ln in joined.splitlines() if ln.strip() and not ln.strip().startswith("[")]
    credits: list[dict[str, str]] = []
    cameras: list[str] = []
    lenses: list[str] = []
    role_keywords = ("direção", "direcao", "fotografia", "operação", "operacao", "câmera", "camera", "produção", "producao", "edição", "edicao", "color", "som", "áudio", "audio", "assist", "foquista", "gaffer", "arte", "still")

    i = 0
    while i < len(lines):
        ln = lines[i]
        low = ln.lower()
        if any(k in low for k in ("cameras", "câmeras")):
            j = i + 1
            while j < len(lines) and not any(k in lines[j].lower() for k in role_keywords) and "sirui" not in lines[j].lower() and "mm" not in lines[j].lower():
                cameras.append(lines[j])
                j += 1
            i = j
            continue
        if "mm" in low or "lente" in low or "sirui" in low or "zeiss" in low or "sigma" in low:
            if "lente" in low and ":" not in ln and i + 1 < len(lines):
                i += 1
                continue
            lenses.append(ln)
        elif ":" in ln and not ln.startswith("http"):
            role, val = ln.split(":", 1)
            if role.strip() and val.strip():
                credits.append({"role": role.strip().title(), "name": val.strip()})
        elif any(k in low for k in role_keywords) and i + 1 < len(lines):
            credits.append({"role": ln.strip().title(), "name": lines[i + 1].strip()})
            i += 2
            continue
        i += 1

    return {
        "camera": ", ".join(cameras),
        "lenses": ", ".join(lenses),
        "credits": credits,
    }


def call_gemini_for_metadata(
    project_name: str,
    text_blobs: list[str],
    media_files: list[Path],
    aspect_label: str,
) -> tuple[dict[str, Any], dict[str, Any] | None]:
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        print("[warn] GEMINI_API_KEY secret is empty — using text fallback parser.")
        return {}, None

    parts: list[dict[str, Any]] = [
        {
            "text": (
                "Você é assistente de catalogação da produtora ÀWA Cinema.\n"
                f"Pasta do projeto: {project_name}\n"
                f"Aspect ratio detectado no vídeo: {aspect_label}\n\n"
                "Leia os arquivos anexos (textos, PDFs ou imagens de ficha técnica) e devolva "
                "APENAS um JSON válido com as chaves:\n"
                '{"title": "", "category": "Publicidade|Ficção|Documentário|Videoclipe|Show Ao Vivo|Bastidores", '
                '"year": "2026", "client": "", "camera": "", "lenses": "", "status": "", '
                '"logline": "", "synopsis": "", "directorNote": "", "youtubeUrl": "", '
                '"makingOf": [], "credits": [{"role": "", "name": ""}]}\n\n'
                "Textos encontrados na pasta:\n" + ("\n---\n".join(text_blobs) if text_blobs else "(nenhum texto)")
            )
        }
    ]

    for mf in media_files[:4]:
        mime, _ = mimetypes.guess_type(str(mf))
        if not mime:
            mime = "application/pdf" if mf.suffix.lower() == ".pdf" else "image/jpeg"
        if mf.stat().st_size <= 8_000_000:
            b64 = base64.b64encode(mf.read_bytes()).decode("ascii")
            parts.append({"inline_data": {"mime_type": mime, "data": b64}})

    url = f"https://generativelanguage.googleapis.com/v1beta/models/{GEMINI_MODEL}:generateContent?key={api_key}"
    resp = requests.post(
        url,
        json={
            "contents": [{"parts": parts}],
            "generationConfig": {"responseMimeType": "application/json", "temperature": 0.2},
        },
        timeout=90,
    )
    if not resp.ok:
        raise RuntimeError(f"Gemini HTTP {resp.status_code}: {resp.text[:300]}")
    payload = resp.json()

    usage_meta = payload.get("usageMetadata") or {}
    in_tok = int(usage_meta.get("promptTokenCount") or 0)
    out_tok = int(usage_meta.get("candidatesTokenCount") or 0)
    cost_usd = (in_tok / 1_000_000) * GEMINI_INPUT_USD_PER_M + (out_tok / 1_000_000) * GEMINI_OUTPUT_USD_PER_M
    usage_record = {
        "date": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        "project": project_name,
        "inputTokens": in_tok,
        "outputTokens": out_tok,
        "tokens": in_tok + out_tok,
        "costUsd": round(cost_usd, 6),
    }

    raw_text = (
        payload.get("candidates", [{}])[0]
        .get("content", {})
        .get("parts", [{}])[0]
        .get("text", "{}")
    )
    try:
        parsed = json.loads(raw_text)
    except json.JSONDecodeError:
        parsed = {}
    return parsed, usage_record


def record_ai_usage(usage_record: dict[str, Any] | None) -> None:
    if not usage_record:
        return
    data = load_json(
        AI_USAGE_PATH,
        {
            "updatedAt": None,
            "currency": "USD",
            "usdToBrl": 5.8,
            "monthlyBudgetUsd": 10.0,
            "model": GEMINI_MODEL,
            "totalRequests": 0,
            "totalInputTokens": 0,
            "totalOutputTokens": 0,
            "totalCostUsd": 0.0,
            "entries": [],
        },
    )
    data["updatedAt"] = datetime.now(timezone.utc).isoformat()
    data["totalRequests"] = int(data.get("totalRequests", 0)) + 1
    data["totalInputTokens"] = int(data.get("totalInputTokens", 0)) + usage_record["inputTokens"]
    data["totalOutputTokens"] = int(data.get("totalOutputTokens", 0)) + usage_record["outputTokens"]
    data["totalCostUsd"] = round(float(data.get("totalCostUsd", 0.0)) + usage_record["costUsd"], 6)
    entries = data.get("entries") or []
    entries.insert(0, usage_record)
    data["entries"] = entries[:100]
    save_json(AI_USAGE_PATH, data)


def backup_draft_to_drive(service: Any, slug: str, draft_json_path: Path) -> None:
    if not DRIVE_ASSETS_ID:
        return
    try:
        media = MediaFileUpload(str(draft_json_path), mimetype="application/json")
        service.files().create(
            body={"name": f"{slug}_draft.json", "parents": [DRIVE_ASSETS_ID]},
            media_body=media,
            fields="id",
            supportsAllDrives=True,
        ).execute()
    except Exception as exc:
        print(f"[warn] Drive backup skipped ({exc})")


def send_gmail_notification(new_drafts: list[dict[str, Any]]) -> None:
    gmail_user = os.environ.get("GMAIL_USER", "").strip()
    gmail_pass = os.environ.get("GMAIL_APP_PASSWORD", "").replace(" ", "").strip()
    gmail_to = os.environ.get("GMAIL_TO", gmail_user).strip()
    if not gmail_user or not gmail_pass or not new_drafts:
        return

    msg = EmailMessage()
    msg["Subject"] = f"[ÀWA Admin] {len(new_drafts)} novo(s) Guide(s) pronto(s) para curadoria"
    msg["From"] = gmail_user
    msg["To"] = gmail_to

    lines = [
        "Olá! Novos projetos da pasta 00_inbox_processar foram fatiados e estão prontos no Portal Admin:",
        "",
    ]
    for d in new_drafts:
        lines.append(f"- {d['title']} ({len(d['takes'])} takes)")
    lines.extend(
        [
            "",
            "Acesse o Portal Admin para selecionar os takes, agrupar sequências e publicar:",
            "https://vitorgoncalvesilva-collab.github.io/awa-site/admin.html",
        ]
    )
    msg.set_content("\n".join(lines))

    try:
        with smtplib.SMTP_SSL("smtp.gmail.com", 465, timeout=20) as smtp:
            smtp.login(gmail_user, gmail_pass)
            smtp.send_message(msg)
        print(f"[mail] notification sent to {gmail_to}")
    except Exception as exc:
        print(f"[warn] Gmail notification failed ({exc})")


def process_project_folder(service: Any, folder: dict[str, Any]) -> dict[str, Any] | None:
    folder_name = folder["name"]
    slug = slugify(folder_name)
    children = list_drive_children(service, folder["id"])
    if not children:
        return None

    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        local_files = [download_drive_file(service, item, tmp_dir) for item in children]

        video_files = [f for f in local_files if f.suffix.lower() in VIDEO_EXTS]
        if not video_files:
            print(f"[skip] {folder_name}: no video file found")
            return None

        master_video = max(video_files, key=lambda p: p.stat().st_size)
        info = probe_video(master_video)
        w, h, dur = info["width"], info["height"], info["duration"]
        is_vertical = h > w
        aspect_css = f"{w} / {h}" if w and h else ("9 / 16" if is_vertical else "16 / 9")
        aspect_label = f"{'9:16' if is_vertical else '16:9'} ({w}×{h})"

        text_blobs: list[str] = []
        media_for_ai: list[Path] = []
        extra_links: list[str] = []
        for f in local_files:
            ext = f.suffix.lower()
            if ext in TEXT_EXTS:
                content = f.read_text(encoding="utf-8", errors="ignore")
                text_blobs.append(f"[{f.name}]\n{content}")
                if "making" in f.name.lower() or "link" in f.name.lower():
                    extra_links.extend(re.findall(r"https?://\S+", content))
            elif ext == ".docx":
                text_blobs.append(f"[{f.name}]\n{extract_docx_text(f)}")
            elif ext == ".pdf" or ext in IMAGE_EXTS:
                media_for_ai.append(f)

        try:
            ai_meta, usage_rec = call_gemini_for_metadata(folder_name, text_blobs, media_for_ai, aspect_label)
            record_ai_usage(usage_rec)
        except Exception as exc:
            print(f"[warn] Gemini metadata extraction failed ({exc})")
            ai_meta = {}

        if not ai_meta and text_blobs:
            ai_meta = parse_text_metadata_fallback(text_blobs)

        takes_dir = DRAFTS_DIR / slug / "takes"
        if takes_dir.exists():
            shutil.rmtree(takes_dir)
        takes_dir.mkdir(parents=True, exist_ok=True)

        scenes = detect_all_scenes(master_video, dur)
        takes: list[dict[str, Any]] = []
        for idx, (start_s, end_s) in enumerate(scenes, start=1):
            mp4_name = f"take_{idx:03d}.mp4"
            jpg_name = f"take_{idx:03d}.jpg"
            out_mp4 = takes_dir / mp4_name
            out_jpg = takes_dir / jpg_name
            encode_take_preview(master_video, start_s, end_s, out_mp4, out_jpg, is_vertical, fps=info["fps"])
            takes.append(
                {
                    "id": f"{slug}-{idx:03d}",
                    "index": idx,
                    "title": f"Take {idx:03d}",
                    "timecode": format_tc(start_s),
                    "startSeconds": round(start_s, 3),
                    "endSeconds": round(end_s, 3),
                    "image": f"admin/drafts/{slug}/takes/{jpg_name}",
                    "video": f"admin/drafts/{slug}/takes/{mp4_name}",
                    "aspect": aspect_css,
                }
            )

        making_of = ai_meta.get("makingOf") or []
        if isinstance(making_of, str):
            making_of = [making_of]
        for link in extra_links:
            if link not in making_of and link != ai_meta.get("youtubeUrl"):
                making_of.append(link)

        draft = {
            "id": slug,
            "status": "AGUARDANDO CURADORIA",
            "driveFolder": f"00_inbox_processar/{folder_name}",
            "driveFolderId": folder["id"],
            "createdAt": datetime.now(timezone.utc).isoformat(),
            "title": ai_meta.get("title") or folder_name,
            "category": ai_meta.get("category") or "Publicidade",
            "year": str(ai_meta.get("year") or datetime.now(timezone.utc).year),
            "client": ai_meta.get("client") or "",
            "aspectRatio": aspect_label,
            "camera": ai_meta.get("camera") or "",
            "lenses": ai_meta.get("lenses") or "",
            "logline": ai_meta.get("logline") or "",
            "synopsis": ai_meta.get("synopsis") or "",
            "directorNote": ai_meta.get("directorNote") or "",
            "youtubeUrl": ai_meta.get("youtubeUrl") or "",
            "makingOf": making_of,
            "credits": ai_meta.get("credits") or [],
            "takes": takes,
        }

        draft_file = DRAFTS_DIR / slug / "draft.json"
        save_json(draft_file, draft)
        backup_draft_to_drive(service, slug, draft_file)
        return draft


def main() -> int:
    service = build_drive_service()
    index_data = load_json(DRAFTS_INDEX_PATH, {"updatedAt": None, "drafts": []})
    existing_ids = {d.get("driveFolderId") for d in index_data.get("drafts", []) if d.get("driveFolderId")}
    force = os.environ.get("FORCE_REPROCESS", "").lower() in {"1", "true", "yes"}

    children = list_drive_children(service, DRIVE_INBOX_ID)
    folders = [c for c in children if c.get("mimeType") == "application/vnd.google-apps.folder"]

    new_drafts: list[dict[str, Any]] = []
    for folder in folders:
        if not force and folder["id"] in existing_ids:
            print(f"[skip] already indexed: {folder['name']}")
            continue
        print(f"[ingest] processing {folder['name']}...")
        draft = process_project_folder(service, folder)
        if draft:
            index_data["drafts"] = [d for d in index_data.get("drafts", []) if d["id"] != draft["id"]]
            index_data["drafts"].insert(0, draft)
            new_drafts.append(draft)

    if new_drafts:
        index_data["updatedAt"] = datetime.now(timezone.utc).isoformat()
        save_json(DRAFTS_INDEX_PATH, index_data)
        send_gmail_notification(new_drafts)
        print(f"[done] added {len(new_drafts)} draft(s).")
    else:
        print("[done] no new folders to ingest.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
