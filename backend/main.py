from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import StreamingResponse
from fastapi.middleware.cors import CORSMiddleware
import yt_dlp
import io
from pathlib import Path
from urllib.parse import quote
import traceback
import json

app = FastAPI(title="YouTube Downloader API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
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

        return {
            "status": "success",
            "title": info.get('title', 'Unknown Video'),
            "duration": info.get('duration', 0),
            "uploader": info.get('uploader', 'Unknown'),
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