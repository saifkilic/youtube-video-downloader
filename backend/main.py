from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import StreamingResponse, FileResponse
from fastapi.middleware.cors import CORSMiddleware
from starlette.background import BackgroundTask
import yt_dlp
import io
from pathlib import Path
from urllib.parse import quote
import traceback
import json
import shutil
import threading
import time
import uuid

app = FastAPI(title="YouTube Downloader API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Disposition", "Content-Length"],
)

BASE_DIR = Path(__file__).parent
FFMPEG_DIR = BASE_DIR / "ffmpeg"
FFMPEG_DIR.mkdir(exist_ok=True)

# Detect bundled ffmpeg
ffmpeg_path = None
for ext in ["", ".exe"]:
    candidate = FFMPEG_DIR / f"ffmpeg{ext}"
    if candidate.exists():
        ffmpeg_path = str(candidate)
        print(f"✅ Using bundled ffmpeg: {ffmpeg_path}")
        break

def content_disposition(filename: str) -> str:
    """Build a header safe for latin-1 encoding, keeping the real name via RFC 5987."""
    ascii_name = filename.encode("ascii", "ignore").decode("ascii")
    ascii_name = ascii_name.replace('"', "").replace("\\", "").strip() or "video.mp4"
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(filename)}"


JOB_DIR = BASE_DIR / ".downloads"
JOB_DIR.mkdir(exist_ok=True)
JOBS: dict[str, dict] = {}
JOBS_LOCK = threading.Lock()
JOB_MAX_AGE = 60 * 60  # drop finished jobs after an hour


def _prune_jobs() -> None:
    """Remove jobs (and their files) that have been sitting around too long."""
    cutoff = time.time() - JOB_MAX_AGE
    with JOBS_LOCK:
        expired = [job_id for job_id, job in JOBS.items() if job.get("created", 0) < cutoff]
        for job_id in expired:
            JOBS.pop(job_id, None)
    for job_id in expired:
        shutil.rmtree(JOB_DIR / job_id, ignore_errors=True)


def _job_public(job: dict) -> dict:
    """The part of a job the client is allowed to see."""
    return {
        "stage": job.get("stage", "preparing"),
        "percent": round(float(job.get("percent") or 0), 1),
        "loaded": job.get("loaded") or 0,
        "total": job.get("total") or 0,
        "speed": job.get("speed") or 0,
        "eta": job.get("eta"),
        "filename": job.get("filename") or "",
        "error": job.get("error") or "",
    }


def _run_download_job(job_id: str, url: str, format_id: str | None) -> None:
    """Download with yt-dlp in a worker thread, reporting progress into the job."""
    job = JOBS[job_id]
    workdir = JOB_DIR / job_id
    workdir.mkdir(parents=True, exist_ok=True)
    cancelled_error = getattr(yt_dlp.utils, "DownloadCancelled", Exception)

    def progress_hook(d):
        if job.get("cancel"):
            raise cancelled_error("cancelled")
        status = d.get("status")
        if status == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            loaded = d.get("downloaded_bytes") or 0
            job.update(
                stage="downloading",
                loaded=loaded,
                total=total,
                percent=(loaded / total * 100) if total else 0.0,
                speed=d.get("speed") or 0,
                eta=d.get("eta"),
            )
        elif status == "finished":
            job.update(stage="processing", percent=99.0, speed=0, eta=None)

    ydl_opts = {
        "format": f"{format_id}+bestaudio/best" if format_id else "bestvideo+bestaudio/best",
        "merge_output_format": "mp4",
        "outtmpl": str(workdir / "%(title).120B.%(ext)s"),
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "retries": 5,
        "fragment_retries": 5,
        "progress_hooks": [progress_hook],
        "http_headers": {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
        },
    }
    if ffmpeg_path:
        ydl_opts["ffmpeg_location"] = ffmpeg_path

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=True)

        media = [
            p for p in workdir.iterdir()
            if p.is_file() and p.suffix.lower() in (".mp4", ".mkv", ".webm", ".m4a", ".mov")
        ]
        if not media:
            raise Exception("The download produced no file")

        output = max(media, key=lambda p: p.stat().st_size)
        title = info.get("title") or output.stem
        job.update(
            stage="ready",
            percent=100.0,
            loaded=output.stat().st_size,
            total=output.stat().st_size,
            speed=0,
            eta=None,
            path=str(output),
            filename=f"{title}{output.suffix}",
        )
        print(f"✅ Download ready: {job['filename']} ({job['total']} bytes)")
    except Exception as e:
        if job.get("cancel"):
            job.update(stage="cancelled")
            print("⚠️ Download cancelled by client")
        else:
            job.update(stage="error", error=str(e) or "The download failed", speed=0, eta=None)
            print(f"❌ Download job failed: {e}")
            traceback.print_exc()
        shutil.rmtree(workdir, ignore_errors=True)


@app.post("/api/download")
async def start_download(url: str = Query(...), format_id: str | None = None):
    """Start a download in the background and return a job id to poll for progress."""
    _prune_jobs()
    job_id = uuid.uuid4().hex
    with JOBS_LOCK:
        JOBS[job_id] = {
            "stage": "preparing",
            "percent": 0.0,
            "loaded": 0,
            "total": 0,
            "speed": 0,
            "created": time.time(),
            "cancel": False,
        }

    print(f"\n🎬 DOWNLOAD STARTED\nVideo ID: {extract_video_id(url)}\nFormat: {format_id or 'best'}\nJob: {job_id}")
    threading.Thread(target=_run_download_job, args=(job_id, url, format_id), daemon=True).start()
    return {"job_id": job_id, "stage": "preparing"}


@app.get("/api/progress/{job_id}")
async def download_progress(job_id: str):
    """Current state of a download job."""
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="That download is no longer available.")
    return _job_public(job)


@app.post("/api/cancel/{job_id}")
async def cancel_download(job_id: str):
    """Ask a running download to stop and clean up after itself."""
    job = JOBS.get(job_id)
    if not job:
        return {"status": "unknown"}
    job["cancel"] = True
    return {"status": "cancelling"}


@app.get("/api/file/{job_id}")
async def download_file(job_id: str):
    """Send a finished download to the browser, then delete it from disk."""
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="That download is no longer available.")

    stage = job.get("stage")
    if stage != "ready":
        raise HTTPException(status_code=409, detail=f"That download is not ready yet ({stage}).")

    path = Path(job["path"])
    if not path.exists():
        raise HTTPException(status_code=410, detail="That file is no longer on disk.")

    def cleanup():
        shutil.rmtree(JOB_DIR / job_id, ignore_errors=True)
        with JOBS_LOCK:
            JOBS.pop(job_id, None)

    suffix = path.suffix.lower()
    media_type = "video/mp4" if suffix in (".mp4", ".m4a") else "video/x-matroska" if suffix == ".mkv" else "video/webm"

    return FileResponse(
        path,
        media_type=media_type,
        headers={
            "Content-Disposition": content_disposition(job.get("filename") or path.name),
            "Cache-Control": "no-cache, no-store, must-revalidate",
        },
        background=BackgroundTask(cleanup),
    )


def extract_video_id(url: str) -> str:
    """Extract video ID from YouTube URL"""
    if 'v=' in url:
        return url.split('v=')[-1].split('&')[0]
    return url.split('/')[-1].split('?')[0]


@app.get("/api/health")
async def health_check():
    """Health check endpoint"""
    return {"status": "ok", "service": "YouTube Downloader"}


@app.get("/api/formats")
async def get_formats(url: str = Query(...)):
    """
    Fetch available formats for a YouTube video.
    This is the ONLY server operation - metadata extraction.
    """
    try:
        ydl_opts = {
            'quiet': True,
            'no_warnings': True,
            'noplaylist': True,
            'http_headers': {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
            },
        }
        
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=False)

        formats = []
        seen = set()

        for f in info.get('formats', []):
            height = f.get('height') or 0
            if height < 144: 
                continue  # Skip very low quality

            ext = f.get('ext', 'mp4')
            key = f"{height}-{ext}"
            
            if key not in seen and height > 0:
                seen.add(key)
                formats.append({
                    'format_id': f.get('format_id'),
                    'resolution': f"{height}p",
                    'fps': f.get('fps', 30),
                    'format_note': f.get('format_note', ''),
                    'ext': ext,
                    'has_video': f.get('vcodec') != 'none',
                    'has_audio': f.get('acodec') != 'none',
                    'filesize': f.get('filesize') or f.get('filesize_approx', 0),
                })

        # Sort by resolution descending
        formats = sorted(
            formats, 
            key=lambda x: int(x['resolution'].replace('p', '')), 
            reverse=True
        )

        video_id = info.get('id') or extract_video_id(url)
        thumbnail = info.get('thumbnail') or (
            f"https://img.youtube.com/vi/{video_id}/hqdefault.jpg" if video_id else None
        )

        return {
            "status": "success",
            "title": info.get('title', 'Unknown Video'),
            "duration": info.get('duration', 0),
            "uploader": info.get('uploader', 'Unknown'),
            "thumbnail": thumbnail,
            "formats": formats[:30]
        }
    except Exception as e:
        traceback.print_exc()
        raise HTTPException(
            status_code=400, 
            detail=f"Failed to fetch formats: {str(e)}"
        )


@app.post("/api/download-stream")
async def download_stream(url: str = Query(...), format_id: str = None):
    """
    Stream video download directly to client.
    Client-side download: browser handles saving the file.
    No server storage required.
    """
    try:
        video_id = extract_video_id(url)
        print(f"\n🎬 STREAMING DOWNLOAD REQUEST\nVideo ID: {video_id}\nFormat: {format_id or 'best'}")

        # Smart format selection
        if not format_id:
            format_str = 'bestvideo+bestaudio/best'
        else:
            format_str = f"{format_id}+bestaudio/best"

        ydl_opts = {
            'format': format_str,
            'merge_output_format': 'mp4',
            'quiet': False,
            'noplaylist': True,
            'retries': 5,
            'fragment_retries': 5,
        }

        if ffmpeg_path:
            ydl_opts['ffmpeg_location'] = ffmpeg_path

        # Download to temporary buffer
        ydl_opts['quiet'] = True
        ydl_opts['no_warnings'] = True

        def generate():
            """Generator to stream video data"""
            try:
                # Use progress hook to track download
                downloaded_file = None
                
                def progress_hook(d):
                    nonlocal downloaded_file
                    if d['status'] == 'finished':
                        downloaded_file = d['filename']
                
                ydl_opts['progress_hooks'] = [progress_hook]
                
                with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                    info = ydl.extract_info(url, download=True)
                    downloaded_file = ydl.prepare_filename(info)
                
                # Stream the downloaded file in chunks
                if downloaded_file and Path(downloaded_file).exists():
                    with open(downloaded_file, 'rb') as f:
                        while True:
                            chunk = f.read(8192)  # 8KB chunks
                            if not chunk:
                                break
                            yield chunk
                    # Clean up temp file
                    Path(downloaded_file).unlink()
                else:
                    raise Exception("Failed to download video")
                    
            except Exception as e:
                print(f"❌ Stream error: {str(e)}")
                traceback.print_exc()
                raise

        # Get video title for filename
        ydl_info_opts = {
            'quiet': True,
            'no_warnings': True,
            'noplaylist': True,
        }
        
        with yt_dlp.YoutubeDL(ydl_info_opts) as ydl:
            info = ydl.extract_info(url, download=False)
            title = info.get('title', 'video')
            # Sanitize filename
            safe_title = "".join(c for c in title if c.isalnum() or c in (' ', '-', '_')).rstrip()
            filename = f"{safe_title}.mp4"

        print(f"✅ Streaming: {filename}")

        # Stream directly to client - browser will trigger download
        return StreamingResponse(
            generate(),
            media_type="video/mp4",
            headers={
                "Content-Disposition": content_disposition(filename),
                "Cache-Control": "no-cache, no-store, must-revalidate",
                "X-Accel-Buffering": "no",  # Disable proxy buffering
            }
        )

    except Exception as e:
        traceback.print_exc()
        raise HTTPException(
            status_code=400, 
            detail=f"Download failed: {str(e)}"
        )


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)