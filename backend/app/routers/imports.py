import json
import os
import shutil
import subprocess
import threading
import time
import uuid
import zipfile
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
from typing import List, Optional

from fastapi import APIRouter, File, HTTPException, Query, Request, UploadFile
from pydantic import BaseModel

from ..db import get_connection
from .folders import ARCHIVE_EXT, IMAGE_EXT, _build_folder_record, _split_tags_csv

router = APIRouter()

IMPORT_DIRNAME = ".import"
MAX_WIDTH = 1920
MAX_HEIGHT = 1080
JPEG_QUALITY = 80
FORBIDDEN_CHARS = '/\\:*?"<>|'

_lock = threading.Lock()
_executor = ThreadPoolExecutor(max_workers=1)
_jobs: dict[str, dict] = {}
_archive_errors: dict[str, str] = {}


def _collection_root() -> Path:
    root = os.getenv("COLLECTION_ROOT")
    if not root:
        raise HTTPException(status_code=400, detail="COLLECTION_ROOT non défini")
    root_path = Path(root)
    if not root_path.exists() or not root_path.is_dir():
        raise HTTPException(status_code=400, detail="COLLECTION_ROOT introuvable")
    return root_path


def _import_dir(sub: str) -> Path:
    d = _collection_root() / IMPORT_DIRNAME / sub
    d.mkdir(parents=True, exist_ok=True)
    return d


def _inbox() -> Path:
    return _import_dir("inbox")


def _work() -> Path:
    return _import_dir("work")


def _tmp() -> Path:
    return _import_dir("tmp")


def _safe_name(name: str) -> str:
    name = (name or "").replace("\\", "/").split("/")[-1].strip()
    name = "".join("_" if ch in FORBIDDEN_CHARS or ord(ch) < 32 else ch for ch in name).strip(" .")
    if not name:
        raise HTTPException(status_code=400, detail="Nom invalide")
    return name


def _unique_path(p: Path) -> Path:
    if not p.exists():
        return p
    k = 1
    while (p.parent / f"{p.stem} ({k}){p.suffix}").exists():
        k += 1
    return p.parent / f"{p.stem} ({k}){p.suffix}"


def _unique_dir(p: Path) -> Path:
    if not p.exists():
        return p
    k = 2
    while (p.parent / f"{p.name} ({k})").exists():
        k += 1
    return p.parent / f"{p.name} ({k})"


def _is_archive(p: Path) -> bool:
    return p.suffix.lower() in ARCHIVE_EXT and not p.name.startswith("._")


def _now() -> str:
    return datetime.now().isoformat()


# ---------------------------------------------------------------------------
# Traitement des archives (portage de tri_modeles_3d.py)
# ---------------------------------------------------------------------------

def _extract_archive(archive: Path, target: Path) -> None:
    target.mkdir(parents=True, exist_ok=True)
    ext = archive.suffix.lower()
    if ext == ".zip":
        with zipfile.ZipFile(archive, "r") as z:
            z.extractall(target)
    elif ext == ".7z":
        import py7zr

        with py7zr.SevenZipFile(archive, mode="r") as z:
            z.extractall(path=target)
    elif ext == ".rar":
        if not shutil.which("unar"):
            raise RuntimeError("unar n'est pas installé (nécessaire pour les .rar)")
        res = subprocess.run(
            ["unar", "-q", "-f", "-o", str(target), str(archive)],
            capture_output=True,
            text=True,
        )
        if res.returncode != 0:
            raise RuntimeError((res.stderr or res.stdout or "échec unar").strip())
    else:
        raise ValueError(f"Format non supporté : {ext}")


def _extract_nested(folder: Path, job: dict) -> None:
    failed: set[str] = set()
    found = True
    while found:
        found = False
        for dirpath, _, filenames in os.walk(folder):
            for fn in filenames:
                p = Path(dirpath) / fn
                if not _is_archive(p) or str(p) in failed:
                    continue
                job["phase"] = f"Extraction imbriquée : {fn}"
                try:
                    _extract_archive(p, p.parent / f"extracted_{p.stem}")
                    p.unlink()
                    found = True
                except Exception as e:
                    failed.add(str(p))
                    job.setdefault("warnings", []).append(f"{fn} : {e}")
                if found:
                    break
            if found:
                break


def _collect_images(folder: Path) -> list[Path]:
    images: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(folder):
        dirnames[:] = [d for d in dirnames if d != "__MACOSX"]
        for fn in filenames:
            if fn.startswith("._"):
                continue
            if Path(fn).suffix.lower() in IMAGE_EXT:
                images.append(Path(dirpath) / fn)
    return images


def _optimize_into(src: Path, dest_dir: Path) -> Path:
    """Redimensionne/compresse src en JPEG dans dest_dir (extension .jpg). Garde l'original si l'image est illisible."""
    try:
        from PIL import Image, ImageOps

        with Image.open(src) as img:
            img = ImageOps.exif_transpose(img)
            if img.mode != "RGB":
                img = img.convert("RGB")
            img.thumbnail((MAX_WIDTH, MAX_HEIGHT), Image.Resampling.LANCZOS)
            dest = _unique_path(dest_dir / f"{src.stem}.jpg")
            img.save(dest, "JPEG", quality=JPEG_QUALITY, optimize=True)
        src.unlink(missing_ok=True)
        return dest
    except Exception as e:
        print(f"[imports] optimisation impossible pour {src.name}: {e}")
        dest = _unique_path(dest_dir / src.name)
        shutil.move(str(src), str(dest))
        return dest


def _write_meta(folder: Path, updates: dict) -> None:
    meta_path = folder / ".stl_collect.json"
    meta: dict = {}
    if meta_path.exists():
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8") or "{}")
        except Exception:
            meta = {}
    if not isinstance(meta, dict):
        meta = {}
    meta.update(updates)
    meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")


def _run_job(job_id: str) -> None:
    job = _jobs[job_id]
    inbox = _inbox()
    archives = [inbox / n for n in job["archives"]]
    extract_root = _tmp() / job_id
    staging = _tmp() / f"{job_id}.project"
    job.update(status="running", started_at=_now())
    try:
        missing = [a.name for a in archives if not a.exists()]
        if missing:
            raise RuntimeError(f"Archive introuvable : {', '.join(missing)}")

        job["total"] = len(archives)
        for i, archive in enumerate(archives):
            job.update(phase=f"Extraction : {archive.name}", current=i)
            _extract_archive(archive, extract_root / f"{i}_{archive.stem}")
        job["current"] = len(archives)

        _extract_nested(extract_root, job)

        images = _collect_images(extract_root)
        staging.mkdir(parents=True, exist_ok=True)
        job.update(phase="Optimisation des images", current=0, total=len(images))
        for k, img in enumerate(images):
            job["current"] = k
            _optimize_into(img, staging)
        job["current"] = len(images)

        job["phase"] = "Finalisation"
        for archive in archives:
            shutil.move(str(archive), str(staging / archive.name))
        _write_meta(staging, {"import": {"archives": job["archives"], "created_at": _now()}})

        dest = _unique_dir(_work() / job["project"])
        staging.rename(dest)
        job.update(status="done", project=dest.name, images=len(images), phase="Terminé")
        for a in job["archives"]:
            _archive_errors.pop(a, None)
    except Exception as e:
        msg = str(e) or e.__class__.__name__
        job.update(status="error", error=msg, phase="Erreur")
        for a in job["archives"]:
            _archive_errors[a] = msg
        if staging.exists():
            for name in job["archives"]:
                moved = staging / name
                if moved.exists() and not (inbox / name).exists():
                    shutil.move(str(moved), str(inbox / name))
            shutil.rmtree(staging, ignore_errors=True)
    finally:
        job["finished_at"] = _now()
        job["finished_ts"] = time.time()
        shutil.rmtree(extract_root, ignore_errors=True)


def _busy_archives() -> set[str]:
    return {a for j in _jobs.values() if j["status"] in ("queued", "running") for a in j["archives"]}


def _submit_job(archive_names: list[str], project_name: str) -> dict:
    with _lock:
        busy = _busy_archives()
        conflict = [a for a in archive_names if a in busy]
        if conflict:
            raise HTTPException(status_code=409, detail=f"Déjà en cours de traitement : {', '.join(conflict)}")
        job_id = uuid.uuid4().hex[:12]
        job = {
            "id": job_id,
            "archives": archive_names,
            "project": project_name,
            "status": "queued",
            "phase": "En attente",
            "current": 0,
            "total": 0,
            "error": None,
            "created_at": _now(),
        }
        _jobs[job_id] = job
        for a in archive_names:
            _archive_errors.pop(a, None)
    _executor.submit(_run_job, job_id)
    return job


def _public_job(job: dict) -> dict:
    return {k: v for k, v in job.items() if k != "finished_ts"}


def _prune_jobs() -> None:
    limit = time.time() - 3600
    with _lock:
        for jid in [jid for jid, j in _jobs.items() if j.get("finished_ts", time.time()) < limit]:
            _jobs.pop(jid, None)


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------

@router.get("/")
def list_imports():
    _prune_jobs()
    inbox = _inbox()
    work = _work()
    root = _collection_root().resolve()

    archive_jobs: dict[str, dict] = {}
    for j in _jobs.values():
        if j["status"] in ("queued", "running"):
            for a in j["archives"]:
                archive_jobs[a] = j

    archives = []
    for e in sorted(os.scandir(inbox), key=lambda x: x.name.lower()):
        p = Path(e.path)
        if not e.is_file() or not _is_archive(p):
            continue
        st = e.stat()
        job = archive_jobs.get(e.name)
        status = job["status"] if job else ("error" if e.name in _archive_errors else "pending")
        archives.append({
            "name": e.name,
            "size": st.st_size,
            "uploaded_at": datetime.fromtimestamp(st.st_mtime).isoformat(),
            "status": status,
            "error": _archive_errors.get(e.name) if not job else None,
            "job": _public_job(job) if job else None,
        })

    overrides: dict[str, str] = {}
    try:
        conn = get_connection()
        cur = conn.cursor()
        cur.execute("SELECT path, thumbnail_path FROM preview_overrides WHERE path LIKE ?", (f"{work}%",))
        overrides = {r[0]: r[1] for r in cur.fetchall()}
        conn.close()
    except Exception:
        pass

    projects = []
    for e in sorted(os.scandir(work), key=lambda x: x.name.lower()):
        if not e.is_dir():
            continue
        p = Path(e.path)
        rec = _build_folder_record(p)
        size = 0
        archive_names = []
        for f in os.scandir(p):
            if f.is_file():
                size += f.stat().st_size
                if _is_archive(Path(f.name)):
                    archive_names.append(f.name)
        projects.append({
            "name": rec["name"],
            "path": rec["path"],
            "counts": {k: rec[k] for k in ("images", "gifs", "videos", "archives", "stls")},
            "thumbnail_path": overrides.get(rec["path"]) or rec["thumbnail_path"],
            "tags": _split_tags_csv(rec["tags"]),
            "to_print": bool(rec["to_print"]),
            "size": size,
            "archives": archive_names,
            "exists_in_collection": (root / rec["name"]).exists(),
        })

    jobs = sorted((_public_job(j) for j in _jobs.values()), key=lambda j: j["created_at"], reverse=True)
    return {"archives": archives, "projects": projects, "jobs": jobs}


@router.post("/upload")
async def upload_archive(
    request: Request,
    filename: str = Query(..., description="Nom de l'archive"),
    auto_process: bool = Query(False, description="Créer le projet automatiquement après l'upload"),
):
    name = _safe_name(filename)
    if not _is_archive(Path(name)):
        raise HTTPException(status_code=400, detail="Format non supporté (.zip, .7z, .rar)")
    inbox = _inbox()
    target = _unique_path(inbox / name)
    part = inbox / f".{target.name}.{uuid.uuid4().hex[:8]}.part"
    written = 0
    try:
        with open(part, "wb") as out:
            async for chunk in request.stream():
                if chunk:
                    out.write(chunk)
                    written += len(chunk)
        if written == 0:
            raise HTTPException(status_code=400, detail="Fichier vide")
        part.rename(target)
    except BaseException:
        part.unlink(missing_ok=True)
        raise
    job = None
    if auto_process:
        job = _submit_job([target.name], _safe_name(target.stem))
    return {"ok": True, "name": target.name, "size": written, "job": _public_job(job) if job else None}


class ProcessRequest(BaseModel):
    archives: List[str]
    project_name: Optional[str] = None


@router.post("/process")
def process_archives(req: ProcessRequest):
    names = [_safe_name(a) for a in req.archives if (a or "").strip()]
    if not names:
        raise HTTPException(status_code=400, detail="Aucune archive sélectionnée")
    inbox = _inbox()
    missing = [n for n in names if not (inbox / n).is_file()]
    if missing:
        raise HTTPException(status_code=404, detail=f"Archive introuvable : {', '.join(missing)}")
    project = _safe_name(req.project_name or Path(names[0]).stem)
    job = _submit_job(names, project)
    return {"ok": True, "job": _public_job(job)}


@router.post("/archives/delete")
def delete_archive(name: str = Query(...)):
    name = _safe_name(name)
    if name in _busy_archives():
        raise HTTPException(status_code=409, detail="Archive en cours de traitement")
    target = _inbox() / name
    if not target.is_file():
        raise HTTPException(status_code=404, detail="Archive introuvable")
    target.unlink()
    _archive_errors.pop(name, None)
    return {"ok": True}


def _work_project(name: str) -> Path:
    p = _work() / _safe_name(name)
    if not p.is_dir():
        raise HTTPException(status_code=404, detail="Projet temporaire introuvable")
    return p


@router.post("/projects/images")
def add_project_images(name: str = Query(...), files: List[UploadFile] = File(...)):
    folder = _work_project(name)
    upload_dir = _tmp() / f"upload_{uuid.uuid4().hex[:12]}"
    upload_dir.mkdir(parents=True)
    added = 0
    try:
        for up in files:
            try:
                fname = _safe_name(up.filename or "")
            except HTTPException:
                continue
            if Path(fname).suffix.lower() not in IMAGE_EXT:
                continue
            src = upload_dir / fname
            with open(src, "wb") as out:
                shutil.copyfileobj(up.file, out, 1024 * 1024)
            _optimize_into(src, folder)
            added += 1
    finally:
        shutil.rmtree(upload_dir, ignore_errors=True)
    if added == 0:
        raise HTTPException(status_code=400, detail="Aucune image valide (.jpg, .jpeg, .png, .webp, .bmp)")
    return {"ok": True, "added": added}


@router.post("/projects/publish")
def publish_project(name: str = Query(...)):
    folder = _work_project(name)
    root = _collection_root()
    dest = root / folder.name
    if dest.exists():
        raise HTTPException(status_code=409, detail="Un projet avec ce nom existe déjà dans la collection")

    now = _now()
    _write_meta(folder, {"added_at": now, "modified_at": now})
    old_path = str(folder)
    shutil.move(old_path, str(dest))

    rec = _build_folder_record(dest)
    conn = get_connection()
    cur = conn.cursor()
    cur.execute(
        "SELECT thumbnail_path FROM preview_overrides WHERE path = ?",
        (old_path,),
    )
    row = cur.fetchone()
    cur.execute("DELETE FROM preview_overrides WHERE path = ?", (old_path,))
    if row and row[0] and str(row[0]).startswith(old_path):
        thumb = str(dest) + str(row[0])[len(old_path):]
        if Path(thumb).exists():
            cur.execute("INSERT OR REPLACE INTO preview_overrides(path, thumbnail_path) VALUES(?, ?)", (str(dest), thumb))
            rec["thumbnail_path"] = thumb
    cur.execute(
        """
        INSERT OR REPLACE INTO folder_index
        (path, name, rel, mtime, images, gifs, videos, archives, stls, tags, rating, thumbnail_path, created_at, modified_at, printed, to_print)
        VALUES (:path, :name, :rel, :mtime, :images, :gifs, :videos, :archives, :stls, :tags, :rating, :thumbnail_path, :created_at, :modified_at, :printed, :to_print)
        """,
        rec,
    )
    for t in _split_tags_csv(rec["tags"]):
        cur.execute("INSERT OR IGNORE INTO tag_catalog(name) VALUES(?)", (t,))
    conn.commit()
    conn.close()
    return {"ok": True, "path": str(dest), "name": dest.name}


@router.post("/projects/discard")
def discard_project(
    name: str = Query(...),
    restore_archives: bool = Query(True, description="Remettre les archives dans la liste des archives uploadées"),
):
    folder = _work_project(name)
    inbox = _inbox()
    restored = []
    if restore_archives:
        for e in os.scandir(folder):
            p = Path(e.path)
            if e.is_file() and _is_archive(p):
                dest = _unique_path(inbox / p.name)
                shutil.move(str(p), str(dest))
                restored.append(dest.name)
    shutil.rmtree(folder)
    try:
        conn = get_connection()
        cur = conn.cursor()
        cur.execute("DELETE FROM preview_overrides WHERE path = ?", (str(folder),))
        conn.commit()
        conn.close()
    except Exception:
        pass
    return {"ok": True, "restored": restored}
