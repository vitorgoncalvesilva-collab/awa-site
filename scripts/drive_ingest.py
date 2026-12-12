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
import time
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

GEMINI_MODELS = ("gemini-2.0-flash", "gemini-2.5-flash", "gemini-1.5-flash")
# Pricing per 1M tokens (USD)
GEMINI_INPUT_USD_PER_M = 0.15
GEMINI_OUTPUT_USD_PER_M = 0.60

NON_DOWNLOADABLE_MIMES = {
    "application/vnd.google-apps.folder",
    "application/vnd.google-apps.shortcut",
    "application/vnd.google-apps.form",
    "application/vnd.google-apps.map",
}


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


def download_drive_file(service: Any, file_item: dict[str, Any], dest_dir: Path) -> Path | None:
    mime = file_item.get("mimeType", "")
    if mime in NON_DOWNLOADABLE_MIMES or (
        mime.startswith("application/vnd.google-apps.")
        and mime not in {"application/vnd.google-apps.document", "application/vnd.google-apps.spreadsheet"}
    ):
        return None
    name = file_item["name"]
    file_id = file_item["id"]

    last_exc: Exception | None = None
    for attempt in range(1, 4):
        if mime == "application/vnd.google-apps.document":
            out_path = dest_dir / f"{name}.txt"
            request = service.files().export_media(fileId=file_id, mimeType="text/plain")
        elif mime == "application/vnd.google-apps.spreadsheet":
            out_path = dest_dir / f"{name}.csv"
            request = service.files().export_media(fileId=file_id, mimeType="text/csv")
        else:
            out_path = dest_dir / name
            request = service.files().get_media(fileId=file_id, supportsAllDrives=True)

        try:
            with io.FileIO(out_path, "wb") as fh:
                downloader = MediaIoBaseDownload(fh, request, chunksize=32 * 1024 * 1024)
                done = False
                while not done:
                    _, done = downloader.next_chunk(num_retries=4)
            return out_path
        except Exception as exc:
            last_exc = exc
            out_path.unlink(missing_ok=True)
            print(f"[retry] download '{name}' attempt {attempt}/3 failed ({exc})")
            time.sleep(2 * attempt)

    if last_exc:
        raise last_exc
    return None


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
    """Detects cuts with PySceneDetect and drops ultra-short flash/dissolve slivers (< 0.45s)."""
    video = open_video(str(video_path))
    scene_manager = SceneManager()
    scene_manager.add_detector(AdaptiveDetector(adaptive_threshold=2.3, min_scene_len=12))
    scene_manager.detect_scenes(video)
    scenes = scene_manager.get_scene_list()

    if not scenes:
        video = open_video(str(video_path))
        scene_manager = SceneManager()
        scene_manager.add_detector(ContentDetector(threshold=24.0, min_scene_len=12))
        scene_manager.detect_scenes(video)
        scenes = scene_manager.get_scene_list()

    if not scenes:
        return [(0.0, max(duration, 1.0))]

    cleaned: list[tuple[float, float]] = []
    for s in scenes:
        st = float(getattr(s[0], "seconds", s[0].get_seconds()))
        en = float(getattr(s[1], "seconds", s[1].get_seconds()))
        if duration > 0:
            en = min(en, duration)
        if (en - st) >= 0.45:
            cleaned.append((st, en))

    return cleaned or [(0.0, max(duration, 1.0))]


def encode_take_preview(
    video_path: Path,
    start_s: float,
    end_s: float,
    out_mp4: Path,
    out_jpg: Path,
    is_vertical: bool,
    fps: float = 24.0,
    total_duration: float = 0.0,
) -> bool:
    if total_duration > 0:
        end_s = min(end_s, max(0.0, total_duration - 0.05))
    raw_dur = end_s - start_s
    if raw_dur < 0.40:
        return False

    frame_sec = 1.0 / max(fps, 12.0)
    # Trim 4 frames (~0.17s at 24fps) from BOTH cut boundaries so adjacent takes NEVER bleed in
    inset = min(4.0 * frame_sec, raw_dur * 0.18)
    safe_start = start_s + inset
    safe_end = end_s - inset
    if safe_end - safe_start < 0.28:
        return False

    # Cap individual gallery/guide loop preview at 10s so uncut 2-minute shots stay lightweight
    clip_dur = min(10.0, safe_end - safe_start)
    scale_filter = "scale=720:-2" if is_vertical else "scale=-2:720"

    # Single-pass VBV-capped 720p encode: crisp CRF 23 quality, capped bitrate, ~6x faster than multi-pass CRF retries
    pre_seek = max(0.0, safe_start - 5.0)
    fine_seek = safe_start - pre_seek
    proc = subprocess.run(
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
            "fast",
            "-crf",
            "23",
            "-maxrate",
            "1400k",
            "-bufsize",
            "2800k",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            str(out_mp4),
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    encoded_ok = proc.returncode == 0 and out_mp4.exists() and out_mp4.stat().st_size > 1024

    if not encoded_ok:
        out_mp4.unlink(missing_ok=True)
        return False

    # Extract poster directly from the already-trimmed MP4 so poster NEVER bleeds or seeks past EOF!
    poster_offset = min(clip_dur * 0.40, 1.2)
    jpg_proc = subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-ss",
            f"{poster_offset:.3f}",
            "-i",
            str(out_mp4),
            "-frames:v",
            "1",
            "-q:v",
            "2",
            str(out_jpg),
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    if jpg_proc.returncode != 0 or not out_jpg.exists() or out_jpg.stat().st_size == 0:
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-i",
                str(out_mp4),
                "-frames:v",
                "1",
                "-q:v",
                "2",
                str(out_jpg),
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

    if not out_jpg.exists() or out_jpg.stat().st_size == 0:
        out_mp4.unlink(missing_ok=True)
        out_jpg.unlink(missing_ok=True)
        return False

    return True


def format_tc(seconds: float) -> str:
    total = int(max(0, seconds))
    h = total // 3600
    m = (total % 3600) // 60
    s = total % 60
    return f"{h:02d}:{m:02d}:{s:02d}:00"


def parse_text_metadata_fallback(text_blobs: list[str]) -> dict[str, Any]:
    """Extracts credits, cameras, and lenses from plain text fichas (colon, inline, or multi-line)."""
    joined = "\n".join(text_blobs)
    lines = [
        ln.strip().lstrip("\ufeff")
        for ln in joined.splitlines()
        if ln.strip() and not ln.strip().startswith("[")
    ]
    credits: list[dict[str, str]] = []
    cameras: list[str] = []
    lenses: list[str] = []

    inline_role_prefixes = (
        "direção de fotografia",
        "direcao de fotografia",
        "operação de câmera",
        "operacao de camera",
        "assistente de câmera",
        "assistênte de câmera",
        "assistente de camera",
        "filmmaker e editor",
        "direção e edição",
        "direcao e edicao",
        "direção",
        "direcao",
        "fotografia",
        "produção executiva",
        "produção",
        "producao",
        "edição e finalização",
        "edição",
        "edicao",
        "montagem",
        "color grading",
        "colorista",
        "color",
        "filmmaker",
        "som direto",
        "áudio",
        "audio",
        "gaffer",
        "foquista",
        "still",
        "arte",
    )

    section: str | None = None
    i = 0
    while i < len(lines):
        ln = lines[i]
        low = ln.lower().rstrip(":")

        if low in {"camera", "câmera", "cameras", "câmeras"}:
            section = "camera"
            i += 1
            continue
        if low in {"lente", "lentes", "objetivas"}:
            section = "lenses"
            i += 1
            continue
        if low in {"ficha técnica", "ficha tecnica", "créditos", "creditos"}:
            section = None
            i += 1
            continue

        if ":" in ln and not ln.startswith("http"):
            role, val = ln.split(":", 1)
            r_clean, v_clean = role.strip(), val.strip()
            if r_clean.lower() in {"camera", "câmera", "cameras", "câmeras"} and v_clean:
                cameras.append(v_clean)
                section = None
                i += 1
                continue
            if r_clean.lower() in {"lente", "lentes"} and v_clean:
                lenses.append(v_clean)
                section = None
                i += 1
                continue
            if r_clean and v_clean:
                credits.append({"role": r_clean, "name": v_clean})
                section = None
                i += 1
                continue

        matched_prefix = next(
            (p for p in inline_role_prefixes if low.startswith(p + " ") or low == p),
            None,
        )
        if matched_prefix:
            section = None
            remainder = ln[len(matched_prefix) :].strip(" -–—:\t")
            role_label = ln[: len(matched_prefix)].strip()
            if role_label.lower() == "assistênte de câmera":
                role_label = "Assistente de Câmera"
            if remainder:
                credits.append({"role": role_label, "name": remainder})
                i += 1
                continue
            elif i + 1 < len(lines):
                credits.append({"role": role_label, "name": lines[i + 1].strip()})
                i += 2
                continue

        if section == "camera":
            cameras.append(ln)
            i += 1
            continue
        if section == "lenses":
            lenses.append(ln)
            i += 1
            continue

        if any(tok in low for tok in ("mm", "sirui", "zeiss", "sigma", "zuiko", "rokinon", "makinon", "newyi")):
            lenses.append(ln)
        elif any(tok in low for tok in ("sony a", "bmpcc", "blackmagic", "bmcc", "lumix", "olympus", "fx3", "fx6", "red ")):
            cameras.append(ln)

        i += 1

    return {
        "camera": ", ".join(dict.fromkeys(cameras)),
        "lenses": ", ".join(dict.fromkeys(lenses)),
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
                "APENAS um JSON válido (objeto, nunca lista) com as chaves:\n"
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

    models_to_try = (
        ("gemini-2.0-flash", "gemini-2.5-flash", "gemini-3.5-flash-lite", "gemini-flash-latest")
        if "GEMINI_MODELS" not in globals()
        else ("gemini-2.0-flash", "gemini-3.5-flash-lite", "gemini-2.5-flash", "gemini-flash-latest")
    )
    payload: dict[str, Any] | None = None
    used_model = models_to_try[0]
    last_err = ""
    for model_name in models_to_try:
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model_name}:generateContent?key={api_key}"
        resp = requests.post(
            url,
            json={
                "contents": [{"parts": parts}],
                "generationConfig": {"responseMimeType": "application/json", "temperature": 0.2},
            },
            timeout=90,
        )
        if resp.ok:
            payload = resp.json()
            used_model = model_name
            break
        last_err = f"{model_name} HTTP {resp.status_code}: {resp.text[:220]}"

    if payload is None:
        raise RuntimeError(f"Gemini failed across models ({last_err})")

    usage_meta = payload.get("usageMetadata") or {}
    in_tok = int(usage_meta.get("promptTokenCount") or 0)
    out_tok = int(usage_meta.get("candidatesTokenCount") or 0)
    cost_usd = (in_tok / 1_000_000) * GEMINI_INPUT_USD_PER_M + (out_tok / 1_000_000) * GEMINI_OUTPUT_USD_PER_M
    usage_record = {
        "date": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        "project": project_name,
        "model": used_model,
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
    if isinstance(parsed, list):
        parsed = parsed[0] if parsed and isinstance(parsed[0], dict) else {}
    if not isinstance(parsed, dict):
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
            "model": usage_record.get("model", "gemini-2.0-flash"),
            "totalRequests": 0,
            "totalInputTokens": 0,
            "totalOutputTokens": 0,
            "totalCostUsd": 0.0,
            "entries": [],
        },
    )
    data["updatedAt"] = datetime.now(timezone.utc).isoformat()
    data["model"] = usage_record.get("model", data.get("model", "gemini-2.0-flash"))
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


def is_video_drive_item(item: dict[str, Any]) -> bool:
    mime = str(item.get("mimeType") or "").lower()
    ext = Path(str(item.get("name") or "")).suffix.lower()
    return ext in VIDEO_EXTS or mime.startswith("video/")


def process_project_folder(service: Any, folder: dict[str, Any], children: list[dict[str, Any]] | None = None) -> dict[str, Any] | None:
    folder_name = folder["name"]
    slug = slugify(folder_name)
    if children is None:
        children = list_drive_children(service, folder["id"])
    if not children:
        return None

    video_items = sorted(
        [item for item in children if is_video_drive_item(item)],
        key=lambda x: str(x.get("name") or "").lower(),
    )
    if not video_items:
        print(f"[skip] {folder_name}: no video file found")
        return None

    non_video_items = [item for item in children if not is_video_drive_item(item)]

    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        # 1. Download lightweight metadata docs/images first
        doc_files = [
            f for f in (download_drive_file(service, item, tmp_dir) for item in non_video_items) if f is not None
        ]

        text_blobs: list[str] = []
        media_for_ai: list[Path] = []
        extra_links: list[str] = []
        for f in doc_files:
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

        takes_dir = DRAFTS_DIR / slug / "takes"
        if takes_dir.exists():
            shutil.rmtree(takes_dir)
        takes_dir.mkdir(parents=True, exist_ok=True)

        # 2. Stream videos ONE BY ONE so multi-video 5GB+ folders never exhaust /tmp or memory
        takes: list[dict[str, Any]] = []
        take_num = 0
        aspect_label: str | None = None

        for v_idx, v_item in enumerate(video_items, start=1):
            v_name = v_item.get("name", f"video_{v_idx}")
            print(f"  [video {v_idx}/{len(video_items)}] downloading & slicing {v_name}...")
            try:
                video_path = download_drive_file(service, v_item, tmp_dir)
            except Exception as exc:
                print(f"  [warn] skipping video '{v_name}' after download retries ({exc})")
                continue
            if video_path is None or not video_path.exists():
                continue

            try:
                v_info = probe_video(video_path)
                vw, vh, vdur = v_info["width"], v_info["height"], v_info["duration"]
                v_is_vertical = vh > vw
                v_aspect_css = f"{vw} / {vh}" if vw and vh else ("9 / 16" if v_is_vertical else "16 / 9")
                if aspect_label is None:
                    aspect_label = f"{'9:16' if v_is_vertical else '16:9'} ({vw}×{vh})"

                scenes = detect_all_scenes(video_path, vdur)
                for start_s, end_s in scenes:
                    idx = take_num + 1
                    mp4_name = f"take_{idx:03d}.mp4"
                    jpg_name = f"take_{idx:03d}.jpg"
                    out_mp4 = takes_dir / mp4_name
                    out_jpg = takes_dir / jpg_name
                    ok = encode_take_preview(
                        video_path,
                        start_s,
                        end_s,
                        out_mp4,
                        out_jpg,
                        v_is_vertical,
                        fps=v_info["fps"],
                        total_duration=vdur,
                    )
                    if not ok:
                        continue
                    take_num += 1
                    takes.append(
                        {
                            "id": f"{slug}-{take_num:03d}",
                            "index": take_num,
                            "title": f"Take {take_num:03d}",
                            "timecode": format_tc(start_s),
                            "startSeconds": round(start_s, 3),
                            "endSeconds": round(end_s, 3),
                            "image": f"admin/drafts/{slug}/takes/{jpg_name}",
                            "video": f"admin/drafts/{slug}/takes/{mp4_name}",
                            "aspect": v_aspect_css,
                        }
                    )
            except Exception as exc:
                print(f"  [warn] failed processing video '{v_name}': {exc}")
            finally:
                video_path.unlink(missing_ok=True)

        if not takes:
            print(f"[warn] {folder_name}: 0 valid takes encoded")
            return None

        if aspect_label is None:
            aspect_label = "16:9 (1920×1080)"

        try:
            ai_meta, usage_rec = call_gemini_for_metadata(folder_name, text_blobs, media_for_ai, aspect_label)
            record_ai_usage(usage_rec)
        except Exception as exc:
            print(f"[warn] Gemini metadata extraction failed ({exc})")
            ai_meta = {}

        if not isinstance(ai_meta, dict):
            ai_meta = {}

        if text_blobs:
            fallback_meta = parse_text_metadata_fallback(text_blobs)
            for k in ("camera", "lenses", "credits"):
                if not ai_meta.get(k) and fallback_meta.get(k):
                    ai_meta[k] = fallback_meta[k]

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


def git_commit_and_push_draft(draft: dict[str, Any]) -> None:
    """ Incrementally pulls latest main, updates admin/drafts/index.json, and pushes immediately."""
    in_ci = os.environ.get("GITHUB_ACTIONS", "").lower() == "true"
    if in_ci:
        subprocess.run(["git", "config", "user.name", "awa-ingest-bot"], cwd=REPO_ROOT, check=False)
        subprocess.run(["git", "config", "user.email", "bot@awa.cinema"], cwd=REPO_ROOT, check=False)
        # Rebase before modifying index.json so concurrent publishes never cause JSON merge conflicts
        subprocess.run(
            ["git", "pull", "--rebase", "--autostash", "origin", "main"],
            cwd=REPO_ROOT,
            check=False,
        )

    fresh_index = load_json(DRAFTS_INDEX_PATH, {"updatedAt": None, "drafts": []})
    fresh_index["drafts"] = [d for d in fresh_index.get("drafts", []) if d.get("id") != draft["id"]]
    fresh_index["drafts"].insert(0, draft)
    fresh_index["updatedAt"] = datetime.now(timezone.utc).isoformat()
    save_json(DRAFTS_INDEX_PATH, fresh_index)

    if not in_ci:
        return

    subprocess.run(["git", "add", "admin/"], cwd=REPO_ROOT, check=False)
    status = subprocess.run(
        ["git", "status", "--porcelain", "admin/"],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    if not status.stdout.strip():
        return

    subprocess.run(
        ["git", "commit", "-m", f"chore(ingest): add generated guide for {draft['id']} ({len(draft['takes'])} takes)"],
        cwd=REPO_ROOT,
        check=False,
    )
    for attempt in range(1, 4):
        push_res = subprocess.run(["git", "push", "origin", "HEAD:main"], cwd=REPO_ROOT, check=False)
        if push_res.returncode == 0:
            print(f"[git] pushed guide '{draft['id']}' to main.")
            return
        print(f"[git] push attempt {attempt}/3 rejected; rebasing and retrying...")
        subprocess.run(["git", "pull", "--rebase", "--autostash", "origin", "main"], cwd=REPO_ROOT, check=False)


def main() -> int:
    service = build_drive_service()
    index_data = load_json(DRAFTS_INDEX_PATH, {"updatedAt": None, "drafts": []})
    existing_ids = {d.get("driveFolderId") for d in index_data.get("drafts", []) if d.get("driveFolderId")}
    force = os.environ.get("FORCE_REPROCESS", "").lower() in {"1", "true", "yes"}

    children = list_drive_children(service, DRIVE_INBOX_ID)
    folders = [c for c in children if c.get("mimeType") == "application/vnd.google-apps.folder"]

    # Inspect pending folders and sort lightest-first so quick guides publish in minutes
    pending: list[tuple[int, dict[str, Any], list[dict[str, Any]]]] = []
    for folder in folders:
        if not force and folder["id"] in existing_ids:
            print(f"[skip] already indexed: {folder['name']}")
            continue
        f_children = list_drive_children(service, folder["id"])
        total_bytes = sum(int(item.get("size") or 0) for item in f_children if is_video_drive_item(item))
        if total_bytes == 0 and not any(is_video_drive_item(item) for item in f_children):
            print(f"[skip] {folder['name']}: no video file found")
            continue
        pending.append((total_bytes, folder, f_children))

    pending.sort(key=lambda entry: entry[0])

    new_drafts: list[dict[str, Any]] = []
    failed_folders: list[str] = []
    max_folders = int(os.environ.get("MAX_FOLDERS_PER_RUN", "4") or "4")
    processed_count = 0
    for total_bytes, folder, f_children in pending:
        if max_folders > 0 and processed_count >= max_folders:
            print(f"[limit] reached MAX_FOLDERS_PER_RUN={max_folders}; remaining folders will run next.")
            break
        mb_str = f"{total_bytes / (1024 * 1024):.1f} MB"
        print(f"[ingest] processing {folder['name']} ({mb_str})...")
        try:
            draft = process_project_folder(service, folder, children=f_children)
        except Exception as exc:
            print(f"[error] failed to process '{folder['name']}': {exc}")
            failed_folders.append(folder["name"])
            continue
        if draft:
            processed_count += 1
            git_commit_and_push_draft(draft)
            new_drafts.append(draft)

    if new_drafts:
        send_gmail_notification(new_drafts)
        print(f"[done] added {len(new_drafts)} draft(s).")
    else:
        print("[done] no new folders to ingest.")

    if failed_folders and not new_drafts:
        print(f"[error] all attempted folders failed: {failed_folders}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
