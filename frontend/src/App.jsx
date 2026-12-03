import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import './index.css';

const API_URL = 'http://localhost:8000';

const totalKnown = (total) => Number(total) > 0;

const formatBytes = (bytes) => {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${parseFloat((bytes / 1024 ** i).toFixed(1))} ${units[i]}`;
};

const formatDuration = (seconds) => {
  if (!seconds) return '';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
};

const hasFps = (fps) => Math.round(Number(fps)) >= 1;

/* One tile per resolution: keep the smoothest copy of each — audio is added for you. */
const videoIdFromUrl = (value) => {
  const match = String(value || '').match(/(?:v=|youtu\.be\/|embed\/|shorts\/|live\/)([A-Za-z0-9_-]{11})/);
  return match ? match[1] : '';
};

const ladderFrom = (formats) => {
  const byHeight = new Map();
  for (const format of formats) {
    const height = parseInt(String(format.resolution).replace('p', ''), 10);
    if (!height) continue;
    const best = byHeight.get(height);
    if (!best || (format.fps || 0) > (best.fps || 0) || (best.filesize === 0 && format.filesize > 0)) {
      byHeight.set(height, { ...format, height });
    }
  }
  return [...byHeight.values()].sort((a, b) => a.height - b.height);
};

const App = () => {
  const [query, setQuery] = useState('');
  const [meta, setMeta] = useState(null);
  const [formats, setFormats] = useState([]);
  const [selected, setSelected] = useState(null);
  const [engine, setEngine] = useState('checking');
  const [loading, setLoading] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const abortRef = useRef(null);
  const jobRef = useRef(null);
  const inputRef = useRef(null);

  const ladder = useMemo(() => ladderFrom(formats), [formats]);
  const previewId = useMemo(() => videoIdFromUrl(query), [query]);
  const previewThumb = previewId ? `https://img.youtube.com/vi/${previewId}/hqdefault.jpg` : '';

  useEffect(() => {
    let alive = true;
    fetch(`${API_URL}/api/health`)
      .then((response) => {
        if (alive) setEngine(response.ok ? 'online' : 'offline');
      })
      .catch(() => {
        if (alive) setEngine('offline');
      });
    return () => {
      alive = false;
    };
  }, []);

  const fetchFormats = useCallback(async (value) => {
    const link = value.trim();
    if (!link) {
      setError('Paste a YouTube link first.');
      inputRef.current?.focus();
      return;
    }

    setError('');
    setNotice('');
    setLoading(true);
    setMeta(null);
    setFormats([]);
    setSelected(null);

    try {
      const response = await fetch(`${API_URL}/api/formats?url=${encodeURIComponent(link)}`);
      const data = await response.json().catch(() => null);

      if (!response.ok || !data || data.status !== 'success') {
        const detail = typeof data?.detail === 'string' ? data.detail : '';
        const unreachable = /Unable to download API page|Connection aborted|ConnectionReset|Connection reset|getaddrinfo|Failed to resolve|timed out|Name or service not known/i.test(detail);
        const unavailable = /Video unavailable|Private video|Sign in to confirm|age-restricted|removed by the uploader/i.test(detail);

        if (unreachable) {
          throw new Error('YouTube could not be reached from this computer. Check your internet connection and try again.');
        }
        if (unavailable) {
          throw new Error('That video is private, age-restricted or unavailable.');
        }
        throw new Error('We could not find that video. Check the link and try again.');
      }

      const options = ladderFrom(data.formats || []);
      if (options.length === 0) {
        throw new Error('No downloadable qualities were found for this video.');
      }

      const preferred =
        options.find((option) => option.height === 1080) ??
        [...options].reverse().find((option) => option.height <= 1080) ??
        options[0];

      setMeta({
        title: data.title || 'Your video',
        channel: data.uploader || '',
        duration: data.duration || 0,
        thumbnail: data.thumbnail || '',
      });
      setFormats(data.formats || []);
      setSelected(preferred);
    } catch (err) {
      setError(err.message || 'We could not find that video. Check the link and try again.');
    } finally {
      setLoading(false);
    }
  }, []);

  const handleSubmit = (event) => {
    event.preventDefault();
    fetchFormats(query);
  };

  const handleDownload = async () => {
    if (!selected || downloading) return;

    setError('');
    setNotice('');
    setDownloading(true);
    setProgress({ stage: 'preparing', percent: 0, loaded: 0, total: 0, speed: 0, eta: null, elapsed: 0 });

    const controller = new AbortController();
    abortRef.current = controller;
    const startedAt = Date.now();
    const elapsed = () => Math.floor((Date.now() - startedAt) / 1000);

    try {
      // 1. Ask the server to fetch the video; it reports progress while it works.
      const startResponse = await fetch(
        `${API_URL}/api/download?url=${encodeURIComponent(query.trim())}&format_id=${selected.format_id}`,
        { method: 'POST', signal: controller.signal },
      );
      const startData = await startResponse.json().catch(() => null);

      if (!startResponse.ok || !startData?.job_id) {
        throw new Error('The download did not start. Try another quality.');
      }

      const jobId = startData.job_id;
      jobRef.current = jobId;

      // 2. Follow the job until the file is ready on the server.
      let state = null;
      while (true) {
        const response = await fetch(`${API_URL}/api/progress/${jobId}`, {
          signal: controller.signal,
          cache: 'no-store',
        });
        const data = await response.json().catch(() => null);

        if (!response.ok || !data) {
          throw new Error('We lost track of the download. Try again.');
        }

        state = data;
        setProgress({
          stage: data.stage,
          percent: data.percent || 0,
          loaded: data.loaded || 0,
          total: data.total || 0,
          speed: data.speed || 0,
          eta: data.eta,
          elapsed: elapsed(),
        });

        if (data.stage === 'ready') break;
        if (data.stage === 'error') throw new Error(data.error || 'The download failed. Try another quality.');
        if (data.stage === 'cancelled') throw new Error('Download cancelled.');

        await new Promise((resolve) => setTimeout(resolve, 400));
      }

      // 3. Copy the finished file from the server to the browser.
      const fileResponse = await fetch(`${API_URL}/api/file/${jobId}`, { signal: controller.signal });
      if (!fileResponse.ok) {
        throw new Error('The video was downloaded but could not be saved. Try again.');
      }

      const disposition = fileResponse.headers.get('content-disposition') || '';
      const utf8Match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
      const plainMatch = disposition.match(/filename="?([^";]+)"?/i);
      const rawName = utf8Match ? decodeURIComponent(utf8Match[1]) : plainMatch ? plainMatch[1] : '';
      const filename = rawName.trim() || state?.filename || `${meta?.title || 'video'}.mp4`;
      const total = parseInt(fileResponse.headers.get('content-length') || '0', 10) || state?.total || 0;

      const reader = fileResponse.body.getReader();
      const chunks = [];
      let received = 0;
      let lastPaint = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.length;

        const now = Date.now();
        if (now - lastPaint > 200) {
          setProgress({
            stage: 'saving',
            percent: total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 0,
            loaded: received,
            total,
            speed: 0,
            eta: 0,
            elapsed: elapsed(),
          });
          lastPaint = now;
        }
      }

      const blob = new Blob(chunks, { type: fileResponse.headers.get('content-type') || 'video/mp4' });
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);

      setProgress({
        stage: 'done',
        percent: 100,
        loaded: received,
        total: received,
        speed: 0,
        eta: 0,
        elapsed: elapsed(),
      });
      setNotice(`Saved ${filename}`);
    } catch (err) {
      if (err.name === 'AbortError') {
        setError('Download cancelled.');
      } else {
        setError(err.message || 'Something went wrong. Try again.');
      }
      setProgress(null);
    } finally {
      setDownloading(false);
      abortRef.current = null;
      jobRef.current = null;
    }
  };

  const cancelDownload = () => {
    const jobId = jobRef.current;
    abortRef.current?.abort();
    if (jobId) {
      fetch(`${API_URL}/api/cancel/${jobId}`, { method: 'POST' }).catch(() => {});
    }
  };

  const stepSelection = (event) => {
    if (!ladder.length) return;
    const index = ladder.findIndex((option) => option.format_id === selected?.format_id);
    let next = null;

    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = Math.min(index + 1, ladder.length - 1);
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = Math.max(index - 1, 0);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = ladder.length - 1;

    if (next === null) return;
    event.preventDefault();
    setSelected(ladder[next]);
    event.currentTarget.querySelectorAll('[role="radio"]')[next]?.focus();
  };

  const engineLabel = engine === 'online' ? 'Ready' : engine === 'offline' ? 'Offline' : 'Connecting…';
  const percent = progress ? Math.round(progress.percent) : 0;
  const progressLabel = (() => {
    if (!progress) return 'Starting…';
    if (progress.stage === 'processing') return 'Finishing up';
    if (progress.stage === 'ready' || progress.stage === 'saving') return 'Saving to your device';
    if (progress.stage === 'done') return 'Saved';
    if (percent > 0) return `Downloading ${percent}%`;
    return 'Starting…';
  })();

  return (
    <div className="shell">
      <a className="skip" href="#workbench">
        Skip to the downloader
      </a>

      <header className="bar">
        <span className="mark">
          yt<span className="mark-slash">/</span>dl
        </span>
        <span className={`status status--${engine}`}>
          <span className="status-dot" aria-hidden="true" />
          {engineLabel}
        </span>
      </header>

      <main className="main">
        <section className="hero" aria-labelledby="hero-title">
          <div className="hero-copy">
            <p className="eyebrow">YouTube downloader</p>
            <h1 className="headline" id="hero-title">
              Want to <em>download</em>
              <br />a video?
            </h1>
            <p className="lede">
              Paste a YouTube link, pick the quality you like, and the video saves straight to your device.
              That is the whole thing.
            </p>
          </div>

          <ol className="steps">
            <li>
              <span className="step-number">1</span>
              Paste the link
            </li>
            <li>
              <span className="step-number">2</span>
              Pick a quality
            </li>
            <li>
              <span className="step-number">3</span>
              Save it to your device
            </li>
          </ol>
        </section>

        <section id="workbench" className="workbench" aria-labelledby="workbench-title">
          <h2 className="sr-only" id="workbench-title">
            Download a video
          </h2>

          <form className="url-form" onSubmit={handleSubmit}>
            <label className="field-label" htmlFor="video-url">
              YouTube link
            </label>
            <div className="field-row">
              <input
                ref={inputRef}
                id="video-url"
                className="field"
                type="text"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="https://www.youtube.com/watch?v=…"
                autoComplete="off"
                spellCheck="false"
                disabled={downloading}
              />
              <button className="fetch" type="submit" disabled={loading || downloading}>
                {loading ? 'Looking…' : 'Show qualities'}
              </button>
            </div>
            <p className="hint">Paste a link and you will see every quality this video offers.</p>
            {previewThumb && (
              <img
                className="link-thumb"
                src={previewThumb}
                alt=""
                loading="lazy"
                onError={(e) => {
                  e.currentTarget.style.display = 'none';
                }}
              />
            )}
          </form>

          {error && (
            <p className="alert alert--error" role="alert">
              {error}
            </p>
          )}

          {notice && (
            <p className="alert alert--note" role="status">
              {notice}
            </p>
          )}

          {loading && (
            <p className="reading" role="status">
              <span className="reading-line" aria-hidden="true" />
              Getting your video…
            </p>
          )}

          {meta && (
            <div className="result">
              {meta.thumbnail && (
                <img
                  className="result-thumb"
                  src={meta.thumbnail}
                  alt=""
                  loading="lazy"
                  onError={(e) => {
                    e.currentTarget.style.display = 'none';
                  }}
                />
              )}
              <div className="result-head">
                <h2 className="result-title">{meta.title}</h2>
                <p className="result-meta">
                  {meta.channel && <span>{meta.channel}</span>}
                  {meta.channel && meta.duration > 0 && <span aria-hidden="true">·</span>}
                  {meta.duration > 0 && <span>{formatDuration(meta.duration)}</span>}
                </p>
              </div>

              <section className="ladder" aria-labelledby="ladder-title">
                <div className="ladder-head">
                  <h3 className="section-title" id="ladder-title">
                    Choose a quality
                  </h3>
                  <p className="ladder-hint">Use arrow keys</p>
                </div>

                <div className="readout">
                  <p className="figure-wrap">
                    <span className="figure" key={selected?.format_id} aria-hidden="true">
                      {selected?.height ?? '—'}
                    </span>
                    <span className="figure-unit" aria-hidden="true">
                      p
                    </span>
                  </p>

                  <dl className="readout-specs">
                    <div>
                      <dt>Approx. size</dt>
                      <dd>{selected?.filesize ? formatBytes(selected.filesize) : 'Shown when it starts'}</dd>
                    </div>
                  </dl>
                </div>

                <div className="ruler" role="radiogroup" aria-label="Video quality" onKeyDown={stepSelection}>
                  {ladder.map((option) => {
                    const active = selected?.format_id === option.format_id;
                    return (
                      <button
                        key={option.format_id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        tabIndex={active ? 0 : -1}
                        className={`ruler-option${active ? ' is-active' : ''}`}
                        onClick={() => setSelected(option)}
                      >
                        <span className="ruler-tick" aria-hidden="true" />
                        <span className="ruler-label">
                          {option.height}
                          <span className="ruler-unit">p</span>
                        </span>
                        <span className="ruler-note">{hasFps(option.fps) ? Math.round(option.fps) : '—'}</span>
                      </button>
                    );
                  })}
                </div>

                <p className="sr-only" aria-live="polite">
                  {selected ? `Selected ${selected.height}p` : 'No quality selected'}
                </p>

                <div className="action">
                  <button
                    className="download"
                    type="button"
                    onClick={handleDownload}
                    disabled={downloading || !selected}
                  >
                    <span className="download-label">
                      {downloading ? progressLabel : `Download ${selected?.height ?? ''}p`}
                    </span>
                    <span className="download-arrow" aria-hidden="true">
                      {downloading ? '···' : '↓'}
                    </span>
                  </button>

                  {downloading && (
                    <button className="cancel" type="button" onClick={cancelDownload}>
                      Cancel
                    </button>
                  )}
                </div>

                {downloading && progress && (
                  <div className="meter-block">
                    <div
                      className="meter"
                      role="progressbar"
                      aria-label="Download progress"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={percent}
                    >
                      <span className="meter-fill" style={{ '--p': percent / 100 }} />
                    </div>
                    <dl className="stats">
                      <div>
                        <dt>Progress</dt>
                        <dd>{percent > 0 ? `${percent}%` : 'Starting'}</dd>
                      </div>
                      <div>
                        <dt>Downloaded</dt>
                        <dd>
                          {formatBytes(progress.loaded)}
                          {totalKnown(progress.total) ? ` / ${formatBytes(progress.total)}` : ''}
                        </dd>
                      </div>
                      <div>
                        <dt>Speed</dt>
                        <dd>{progress.speed ? `${(progress.speed / 1048576).toFixed(1)} MB/s` : '—'}</dd>
                      </div>
                      <div>
                        <dt>Time</dt>
                        <dd>{`${progress.elapsed}s`}</dd>
                      </div>
                    </dl>
                  </div>
                )}
              </section>
            </div>
          )}

          {!meta && !loading && (
            <section className="idle" aria-labelledby="idle-title">
              <div className="ladder-head">
                <h2 className="section-title" id="idle-title">
                  Choose a quality
                </h2>
                <p className="ladder-hint">Nothing loaded yet</p>
              </div>
              <div className="idle-scale" aria-hidden="true">
                {[144, 240, 360, 480, 720, 1080, 1440, 2160].map((height) => (
                  <span className="idle-tick" key={height}>
                    <span className="ruler-tick" />
                    <span className="ruler-label">{height}</span>
                  </span>
                ))}
              </div>
              <p className="idle-note">
                Paste a link above and the qualities available for that video will show up here.
              </p>
            </section>
          )}
        </section>
      </main>

      <footer className="footer">
        <p className="disclaimer">
          Download only videos you own or have permission to use. Please respect YouTube&apos;s Terms of
          Service and copyright law.
        </p>
        <p className="colophon">
          <span>Free to use</span>
          <span>Downloads go straight to your device</span>
        </p>
      </footer>
    </div>
  );
};

export default App;
