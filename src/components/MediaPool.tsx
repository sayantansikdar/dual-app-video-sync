import { useEffect, useRef, useState, type DragEvent } from 'react';
import { UPLOAD_LIMITS, type VideoInfo } from '../../shared/videos.js';
import { shortTime } from '../lib/format.js';
import {
  deleteVideo,
  formatBytes,
  mimeTypeOf,
  posterUrl,
  probeVideo,
  titleFromFileName,
  UploadAbortedError,
  uploadPoster,
  uploadVideo,
  validateFile,
} from '../lib/media.js';
import { Icon } from './Icon.js';

interface Props {
  videos: readonly VideoInfo[];
  onAirId: string | null;
  /** Commands can be sent (connected, nothing in flight). */
  canLoad: boolean;
  onLoad: (video: VideoInfo) => void;
  onLog: (level: 'info' | 'warn' | 'error' | 'cmd', text: string) => void;
  onError: (text: string) => void;
  onSuccess: (text: string) => void;
}

interface UploadJob {
  name: string;
  phase: 'checking' | 'uploading' | 'finishing';
  progress: number;
  abort: AbortController;
}

export function MediaPool({ videos, onAirId, canLoad, onLoad, onLog, onError, onSuccess }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [job, setJob] = useState<UploadJob | null>(null);
  const [dragging, setDragging] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  // Removing deletes the file for every controller, so it takes a second click.
  const [confirming, setConfirming] = useState<string | null>(null);
  useEffect(() => {
    if (!confirming) return;
    const t = setTimeout(() => setConfirming(null), 4000);
    return () => clearTimeout(t);
  }, [confirming]);

  // Uploads first (newest first), then the built-in test clips.
  const uploads = videos.filter((v) => v.kind === 'upload');
  const builtins = videos.filter((v) => v.kind !== 'upload');

  async function upload(file: File) {
    if (job) return;
    const problem = validateFile(file);
    if (problem) return onError(`${file.name}: ${problem}`);
    const mimeType = mimeTypeOf(file)!;
    const abort = new AbortController();
    const title = titleFromFileName(file.name);
    setJob({ name: title, phase: 'checking', progress: 0, abort });
    try {
      const probe = await probeVideo(file);
      if (abort.signal.aborted) throw new UploadAbortedError('Upload cancelled.');
      setJob((j) => j && { ...j, phase: 'uploading' });
      onLog('cmd', `Upload "${title}" (${formatBytes(file.size)}, ${shortTime(probe.durationMs)})`);
      const info = await uploadVideo(
        file,
        { title, durationMs: probe.durationMs, mimeType },
        (p) => setJob((j) => j && { ...j, progress: p }),
        abort.signal,
      );
      setJob((j) => j && { ...j, phase: 'finishing', progress: 1 });
      if (probe.poster) await uploadPoster(info.id, probe.poster).catch(() => {}); // a thumbnail is optional
      onLog('info', `Uploaded "${info.title}". Click it to put it on air.`);
      onSuccess(`Uploaded "${info.title}". Click it in the Media Pool to put it on air.`);
    } catch (err) {
      if (err instanceof UploadAbortedError) onLog('warn', `Upload of "${title}" cancelled`);
      else {
        const message = err instanceof Error ? err.message : String(err);
        onLog('error', `Upload of "${title}" failed: ${message}`);
        onError(`Upload failed: ${message}`);
      }
    } finally {
      setJob(null);
    }
  }

  async function remove(video: VideoInfo) {
    if (confirming !== video.id) {
      setConfirming(video.id);
      return;
    }
    setConfirming(null);
    setRemoving(video.id);
    try {
      await deleteVideo(video.id);
      onLog('info', `Removed "${video.title}"`);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setRemoving(null);
    }
  }

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) void upload(file);
  };

  return (
    <section
      className={`panel media-pool ${dragging ? 'is-dragging' : ''}`}
      aria-label="Media pool"
      onDragOver={(e) => {
        if (job || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false);
      }}
      onDrop={onDrop}
    >
      <div className="panel-head">
        <h2>Media Pool</h2>
        <button
          className="btn btn-sm upload-btn"
          onClick={() => inputRef.current?.click()}
          disabled={job != null}
          title={`Upload a video (MP4, WebM, MOV; up to ${formatBytes(UPLOAD_LIMITS.MAX_BYTES)})`}
        >
          <Icon name="upload" /> Upload
        </button>
        <input
          ref={inputRef}
          type="file"
          accept="video/mp4,video/webm,video/quicktime,video/ogg,video/x-m4v,.mp4,.m4v,.webm,.mov,.ogv"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = ''; // allow picking the same file again
            if (file) void upload(file);
          }}
        />
      </div>

      <ul className="clips">
        {job && (
          <li>
            <div className="clip clip-uploading" role="status">
              <span className="clip-thumb upload-thumb">
                <Icon name="upload" size={22} />
              </span>
              <span className="clip-meta">
                <span className="clip-title">{job.name}</span>
                <span className="clip-desc">
                  {job.phase === 'checking'
                    ? 'Checking the file plays in this browser…'
                    : job.phase === 'finishing'
                      ? 'Finishing…'
                      : `Uploading ${Math.round(job.progress * 100)}%`}
                </span>
                <span className="progress">
                  <span style={{ width: `${Math.round(job.progress * 100)}%` }} />
                </span>
              </span>
              {job.phase !== 'finishing' && (
                <button className="ibtn clip-cancel" onClick={() => job.abort.abort()} title="Cancel upload">
                  <Icon name="close" />
                </button>
              )}
            </div>
          </li>
        )}

        {uploads.length === 0 && !job && (
          <li className="drop-hint">
            <Icon name="upload" size={18} />
            <span>
              Drop a video here or use <strong>Upload</strong> to play your own file on every display.
            </span>
          </li>
        )}

        {[...uploads, ...builtins].map((v) => {
          const active = onAirId === v.id;
          const poster = posterUrl(v);
          return (
            <li key={v.id} className="clip-item">
              <button
                className={`clip ${active ? 'clip-active' : ''}`}
                disabled={!canLoad}
                onClick={() => !active && onLoad(v)}
                aria-pressed={active}
              >
                <span className="clip-thumb">
                  {poster ? <img src={poster} alt="" loading="lazy" /> : <span className="thumb-fallback"><Icon name="film" size={26} /></span>}
                  <span className="clip-dur">{shortTime(v.durationMs)}</span>
                  {active && <span className="clip-onair">ON AIR</span>}
                  {v.kind === 'upload' && !active && <span className="clip-kind">UPLOAD</span>}
                </span>
                <span className="clip-meta">
                  <span className="clip-title">{v.title}</span>
                  <span className="clip-desc">{v.description}</span>
                </span>
              </button>
              {v.kind === 'upload' && (
                <button
                  className={`ibtn clip-remove ${confirming === v.id ? 'is-confirming' : ''}`}
                  onClick={() => remove(v)}
                  disabled={active || removing === v.id}
                  title={
                    active
                      ? 'On air: load another video before removing it'
                      : confirming === v.id
                        ? 'Click again to remove it for everyone'
                        : 'Remove this upload'
                  }
                  aria-label={confirming === v.id ? `Confirm removing ${v.title}` : `Remove ${v.title}`}
                >
                  <Icon name="trash" />
                  {confirming === v.id && <span>Remove?</span>}
                </button>
              )}
            </li>
          );
        })}
      </ul>

      {dragging && (
        <div className="drop-overlay">
          <Icon name="upload" size={28} />
          <span>Drop to upload</span>
        </div>
      )}
    </section>
  );
}
