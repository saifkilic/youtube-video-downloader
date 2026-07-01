import React, { useState, useEffect, useRef } from 'react';
import './index.css';

const App = () => {
  const [url, setUrl] = useState('');
  const [formats, setFormats] = useState([]);
  const [selectedFormat, setSelectedFormat] = useState(null);
  const [videoTitle, setVideoTitle] = useState('');
  const [videoInfo, setVideoInfo] = useState(null);
  const [loading, setLoading] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const abortControllerRef = useRef(null);

  const API_URL = 'http://localhost:8000';

  // Fetch available formats when URL changes
  useEffect(() => {
    const timer = setTimeout(() => {
      if (url.trim() && (url.includes('youtube.com') || url.includes('youtu.be'))) {
        fetchFormats();
      }
    }, 800);

    return () => clearTimeout(timer);
  }, [url]);

  const fetchFormats = async () => {
    if (!url.trim()) return;

    setError('');
    setLoading(true);
    setFormats([]);
    setSelectedFormat(null);
    setVideoInfo(null);

    try {
      const response = await fetch(
        `${API_URL}/api/formats?url=${encodeURIComponent(url)}`
      );
      
      if (!response.ok) {
        throw new Error('Failed to load video information');
      }

      const data = await response.json();

      if (data.status === 'success') {
        setVideoTitle(data.title);
        setVideoInfo({
          title: data.title,
          duration: data.duration,
          uploader: data.uploader,
        });
        setFormats(data.formats);
        if (data.formats.length > 0) {
          setSelectedFormat(data.formats[0].format_id);
        }
      } else {
        setError(data.detail || 'Unable to load video information');
      }
    } catch (err) {
      setError('Unable to load video. Please check the URL and try again.');
      console.error('Format fetch error:', err);
    } finally {
      setLoading(false);
    }
  };

  const formatDuration = (seconds) => {
    if (!seconds) return 'Unknown';
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;
    
    if (hours > 0) {
      return `${hours}h ${minutes}m`;
    }
    return `${minutes}m ${secs}s`;
  };

  const handleDownload = async () => {
    if (!selectedFormat) {
      setError('Please select a quality format');
      return;
    }

    if (!url.trim()) {
      setError('Please enter a YouTube URL');
      return;
    }

    setError('');
    setSuccess('');
    setDownloading(true);
    setProgress({ 
      status: 'starting', 
      loaded: 0, 
      total: 0,
      percent: 0,
      speed: 'Initializing...'
    });

    // Create abort controller for cancellation
    abortControllerRef.current = new AbortController();
    const startTime = Date.now();
    let lastUpdate = startTime;

    try {
      const downloadUrl = 
        `${API_URL}/api/download-stream?url=${encodeURIComponent(url)}&format_id=${selectedFormat}`;

      const response = await fetch(downloadUrl, {
        method: 'POST',
        signal: abortControllerRef.current.signal,
      });

      if (!response.ok) {
        throw new Error('Server returned an error. Check the URL and try again.');
      }

      // Get total size if available
      const contentLength = response.headers.get('content-length');
      const total = contentLength ? parseInt(contentLength, 10) : 0;

      // Get filename from response headers
      const contentDisposition = response.headers.get('content-disposition');
      let filename = 'video.mp4';
      if (contentDisposition) {
        const filenameMatch = contentDisposition.match(/filename=([^;]+)/);
        if (filenameMatch) {
          filename = filenameMatch[1].replace(/"/g, '');
        }
      }

      // Read the response as a blob with progress tracking
      const reader = response.body.getReader();
      const chunks = [];
      let receivedLength = 0;

      while (true) {
        const { done, value } = await reader.read();

        if (done) break;

        chunks.push(value);
        receivedLength += value.length;

        // Update progress
        const now = Date.now();
        if (now - lastUpdate > 250) {  // Update every 250ms
          const timeElapsed = (now - startTime) / 1000; // seconds
          const speed = receivedLength / timeElapsed; // bytes per second
          const speedMB = (speed / 1024 / 1024).toFixed(2);
          
          let percent = 0;
          if (total > 0) {
            percent = Math.round((receivedLength / total) * 100);
          }

          setProgress({
            status: 'downloading',
            loaded: receivedLength,
            total: total,
            percent: percent,
            speed: `${speedMB} MB/s`,
            timeElapsed: Math.floor(timeElapsed),
          });

          lastUpdate = now;
        }
      }

      // Combine chunks into blob
      const blob = new Blob(chunks, { type: 'video/mp4' });

      // Trigger download
      const blobUrl = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.URL.revokeObjectURL(blobUrl);

      setProgress({
        status: 'completed',
        percent: 100,
        loaded: receivedLength,
        total: receivedLength,
      });

      setSuccess(`Download complete: ${filename}`);
      resetForm();

    } catch (err) {
      if (err.name === 'AbortError') {
        setError('Download cancelled');
      } else {
        setError(`Download failed: ${err.message}`);
        console.error('Download error:', err);
      }
      setProgress(null);
    } finally {
      setDownloading(false);
      abortControllerRef.current = null;
    }
  };

  const cancelDownload = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      setDownloading(false);
      setProgress(null);
    }
  };

  const resetForm = () => {
    setUrl('');
    setFormats([]);
    setSelectedFormat(null);
    setVideoTitle('');
    setVideoInfo(null);
    setProgress(null);
    setTimeout(() => setSuccess(''), 3000);
  };

  const formatBytes = (bytes) => {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  };

  const isValidUrl = url.includes('youtube.com') || url.includes('youtu.be');

  return (
    <div className="downloader-container">
      {/* Header */}
      <header className="downloader-header">
        <div className="header-content">
          <h1 className="header-title">YouTube Downloader</h1>
          <p className="header-subtitle">
            Download videos directly to your device with the quality you prefer
          </p>
        </div>
      </header>

      {/* Main Content */}
      <main className="downloader-main">
        {/* Input Section */}
        <section className="input-section">
          <div className="input-group">
            <label htmlFor="url-input" className="input-label">
              Video URL
            </label>
            <input
              id="url-input"
              type="text"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="Paste YouTube link here (youtube.com or youtu.be)"
              className="input-field"
              disabled={downloading}
            />
            {url && !isValidUrl && (
              <p className="input-hint input-hint--error">
                Please enter a valid YouTube URL
              </p>
            )}
          </div>
        </section>

        {/* Error Message */}
        {error && (
          <div className="message message--error" role="alert">
            <svg className="message-icon" viewBox="0 0 20 20" fill="currentColor">
              <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z" clipRule="evenodd" />
            </svg>
            <span>{error}</span>
          </div>
        )}

        {/* Success Message */}
        {success && (
          <div className="message message--success" role="alert">
            <svg className="message-icon" viewBox="0 0 20 20" fill="currentColor">
              <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
            </svg>
            <span>{success}</span>
          </div>
        )}

        {/* Video Info Section */}
        {videoInfo && (
          <section className="video-info-section">
            <div className="video-info-header">
              <h3 className="video-info-title">{videoInfo.title}</h3>
            </div>
            <div className="video-info-details">
              <div className="info-item">
                <span className="info-label">Duration</span>
                <span className="info-value">{formatDuration(videoInfo.duration)}</span>
              </div>
              <div className="info-item">
                <span className="info-label">Channel</span>
                <span className="info-value">{videoInfo.uploader}</span>
              </div>
            </div>
          </section>
        )}

        {/* Format Selection */}
        {formats.length > 0 && (
          <section className="format-section">
            <div className="section-header">
              <h2 className="section-title">Available Quality Options</h2>
              <p className="format-count">{formats.length} formats available</p>
            </div>

            <div className="format-grid">
              {formats.map((format) => (
                <div
                  key={format.format_id}
                  className={`format-card ${
                    selectedFormat === format.format_id ? 'format-card--selected' : ''
                  }`}
                  onClick={() => setSelectedFormat(format.format_id)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      setSelectedFormat(format.format_id);
                    }
                  }}
                >
                  <div className="format-card-header">
                    <div className="format-resolution">{format.resolution}</div>
                    {format.fps && <div className="format-fps">{format.fps}fps</div>}
                  </div>
                  
                  <div className="format-badges">
                    {format.has_video && <span className="badge badge--video">Video</span>}
                    {format.has_audio && <span className="badge badge--audio">Audio</span>}
                  </div>

                  {format.filesize > 0 && (
                    <p className="format-filesize">{formatBytes(format.filesize)}</p>
                  )}
                  
                  {format.format_note && (
                    <p className="format-note">{format.format_note}</p>
                  )}

                  <div className="format-select-indicator">
                    <svg viewBox="0 0 20 20" fill="currentColor">
                      <path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd" />
                    </svg>
                  </div>
                </div>
              ))}
            </div>

            {/* Download Button */}
            <div className="download-button-group">
              <button
                onClick={handleDownload}
                disabled={!selectedFormat || downloading || loading}
                className="btn btn--primary"
              >
                {downloading ? (
                  <>
                    <span className="btn-spinner"></span>
                    Downloading to your device...
                  </>
                ) : (
                  <>
                    <svg className="btn-icon" viewBox="0 0 20 20" fill="currentColor">
                      <path fillRule="evenodd" d="M3 17a1 1 0 011-1h12a1 1 0 110 2H4a1 1 0 01-1-1zm3.293-7.707a1 1 0 011.414 0L9 10.586V3a1 1 0 112 0v7.586l1.293-1.293a1 1 0 111.414 1.414l-3 3a1 1 0 01-1.414 0l-3-3a1 1 0 010-1.414z" clipRule="evenodd" />
                    </svg>
                    Download Video
                  </>
                )}
              </button>
              
              {downloading && (
                <button
                  onClick={cancelDownload}
                  className="btn btn--cancel"
                >
                  Cancel
                </button>
              )}
            </div>
          </section>
        )}

        {/* Progress Indicator */}
        {downloading && progress && (
          <section className="progress-section">
            <div className="progress-header">
              <h3 className="progress-title">
                {progress.status === 'downloading' ? 'Downloading' : 'Processing'}
              </h3>
              <span className={`progress-status progress-status--${progress.status}`}>
                {progress.status === 'downloading' ? 'In Progress' : 'Complete'}
              </span>
            </div>

            {progress.status === 'downloading' && (
              <>
                <div className="progress-bar-container">
                  <div className="progress-bar-track">
                    <div 
                      className="progress-bar-fill"
                      style={{
                        width: `${Math.min(progress.percent, 100)}%`
                      }}
                    ></div>
                  </div>
                  <span className="progress-percent">{progress.percent}%</span>
                </div>

                <div className="progress-details">
                  <div className="progress-item">
                    <span className="progress-label">Speed</span>
                    <span className="progress-value">{progress.speed}</span>
                  </div>
                  <div className="progress-item">
                    <span className="progress-label">Downloaded</span>
                    <span className="progress-value">
                      {formatBytes(progress.loaded)} 
                      {progress.total > 0 && ` / ${formatBytes(progress.total)}`}
                    </span>
                  </div>
                  {progress.timeElapsed && (
                    <div className="progress-item">
                      <span className="progress-label">Time</span>
                      <span className="progress-value">{progress.timeElapsed}s</span>
                    </div>
                  )}
                </div>
              </>
            )}

            {progress.status === 'completed' && (
              <div className="progress-finished">
                <svg viewBox="0 0 20 20" fill="currentColor">
                  <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
                </svg>
                <p>Download saved to your device!</p>
              </div>
            )}
          </section>
        )}

        {/* Loading State */}
        {loading && (
          <section className="loading-section">
            <div className="spinner-container">
              <div className="spinner"></div>
              <p className="loading-text">Fetching video information...</p>
            </div>
          </section>
        )}

        {/* Empty State */}
        {!loading && formats.length === 0 && !url && (
          <section className="empty-state">
            <h3 className="empty-state-title">Ready to download</h3>
            <p className="empty-state-text">
              Paste a YouTube URL above to get started. Choose your preferred quality and download directly to your device.
            </p>
          </section>
        )}
      </main>

      {/* Footer */}
      <footer className="downloader-footer">
        <p className="footer-text">
          Developed by Saif
        </p>
      </footer>
    </div>
  );
};

export default App;