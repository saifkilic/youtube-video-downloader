# YouTube Downloader

A self-hosted YouTube downloader with a FastAPI backend and a React frontend. Paste a video URL, pick a quality, and the video streams directly to your browser — nothing is stored on the server.

## Demo

![Demo](assets/demo.gif)

Paste a link, pick a quality, and watch the download progress live.


**This project is not hosted live.** Publicly hosting a service that downloads YouTube videos raises copyright and Terms of Service concerns, since it would let anyone redistribute or download copyrighted content without the rights holder's permission. Running your own local instance for personal, non-commercial use (e.g. saving your own content, or content you have the rights/permission to download) is a different matter, but a public deployment is not something this project intends to offer. Please respect YouTube's Terms of Service and applicable copyright law when using this software.

## Features

- Fetch available video/audio quality formats for a given YouTube URL
- Select a resolution and download directly to your device
- Streamed download — no video files are ever saved on the server
- Live download progress (speed, percentage, bytes transferred)
- Cancel an in-progress download

## Tech Stack

**Backend**
- [FastAPI](https://fastapi.tiangolo.com/)
- [yt-dlp](https://github.com/yt-dlp/yt-dlp) for extracting video metadata and streams
- Optional bundled `ffmpeg` for merging separate video/audio streams

**Frontend**
- React
- Plain CSS (no UI framework)

## Project Structure

```
.
├── main.py          # FastAPI backend
├── App.jsx           # React frontend component
├── index.css          # Frontend styling
└── ffmpeg/            # (optional) place a bundled ffmpeg binary here
```

## Getting Started

### Prerequisites

- Python 3.9+
- Node.js 18+ (if running the frontend via a bundler such as Vite/CRA)
- `ffmpeg` on your system PATH, or placed inside `ffmpeg/` next to `main.py`

### Backend Setup

```bash
pip install fastapi uvicorn yt-dlp
python main.py
```

The API will start on `http://localhost:8000`.

### Frontend Setup

Drop `App.jsx` and `index.css` into a React project (e.g. created with Vite) and run it as usual:

```bash
npm install
npm run dev
```

By default the frontend expects the API at `http://localhost:8000`. Update `API_URL` in `App.jsx` if your backend runs elsewhere.

## API Endpoints

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/health` | Health check |
| `GET` | `/api/formats?url=<video_url>` | Fetch available quality formats for a video |
| `POST` | `/api/download-stream?url=<video_url>&format_id=<id>` | Stream the selected format directly to the client |

## How It Works

1. The frontend sends a video URL to `/api/formats`, which uses `yt-dlp` to extract metadata (title, duration, available resolutions) without downloading anything.
2. The user selects a quality and clicks download.
3. The backend streams the video (merging video/audio with `ffmpeg` if needed) directly to the client as chunks, with no intermediate file left behind once the stream finishes.
4. The browser saves the completed download to the user's device.

