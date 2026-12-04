import { UPLOAD_LIMITS, UPLOAD_TYPES, type VideoInfo } from '../../shared/videos.js';
import { appPath } from './paths.js';
import { serverHttpOrigin } from './realtime.js';

/** Built-in clips are static app files; uploads are served by the realtime server. */
export function mediaUrl(video: VideoInfo): string {
  return video.kind === 'upload' ? serverHttpOrigin() + video.src : appPath(video.src);
}

export function posterUrl(video: VideoInfo): string | null {
  if (!video.poster) return null;
  return video.kind === 'upload' ? serverHttpOrigin() + video.poster : appPath(video.poster);
}

export function formatBytes(n: number): string {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

export interface Probe {
  durationMs: number;
  width: number;
  height: number;
  poster: Blob | null;
}

/** Some systems report an empty or generic type for .mov/.m4v; fall back to the extension. */
export function mimeTypeOf(file: File): string | null {
  const type = file.type.toLowerCase();
  if (UPLOAD_TYPES[type]) return type;
  const ext = file.name.toLowerCase().split('.').pop();
  const byExt: Record<string, string> = { mp4: 'video/mp4', m4v: 'video/x-m4v', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg' };
  return (ext && byExt[ext]) || null;
}

/**
 * Checks, before uploading, that this browser can actually decode the file,
 * and reads its duration (the server needs it to clamp the timeline) and a
 * thumbnail for the media pool. A file that fails here would fail on the
 * Displays too, so it is better to refuse it now than after a long upload.
 */
export function probeVideo(file: File, timeoutMs = 20_000): Promise<Probe> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
      fn();
    };
    const unplayable = () =>
      done(() => reject(new Error('This browser cannot play this file. Use MP4 (H.264 + AAC) or WebM.')));
    const timer = setTimeout(unplayable, timeoutMs);

    video.onerror = unplayable;
    video.onloadedmetadata = () => {
      if (!Number.isFinite(video.duration) || video.duration <= 0) {
        return done(() => reject(new Error('Could not read the video duration.')));
      }
      if (!video.videoWidth) return done(() => reject(new Error('The file has no video track.')));
      // Seek a little in for a representative thumbnail.
      video.currentTime = Math.min(1, video.duration * 0.1);
    };
    video.onseeked = () => {
      const durationMs = Math.round(video.duration * 1000);
      const meta = { durationMs, width: video.videoWidth, height: video.videoHeight };
      captureFrame(video).then(
        (poster) => done(() => resolve({ ...meta, poster })),
        () => done(() => resolve({ ...meta, poster: null })),
      );
    };
    video.src = url;
  });
}

function captureFrame(video: HTMLVideoElement): Promise<Blob | null> {
  const width = 320;
  const height = Math.max(1, Math.round((video.videoHeight / video.videoWidth) * width));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.resolve(null);
  ctx.drawImage(video, 0, 0, width, height);
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.72));
}

export class UploadAbortedError extends Error {}

/**
 * Uploads with XMLHttpRequest because fetch() cannot report upload progress.
 * The body is the raw file; title and duration travel in the query string.
 */
export function uploadVideo(
  file: File,
  meta: { title: string; durationMs: number; mimeType: string },
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
): Promise<VideoInfo> {
  const qs = new URLSearchParams({ title: meta.title, durationMs: String(meta.durationMs) });
  return send<VideoInfo>('POST', `/api/videos?${qs}`, file, meta.mimeType, onProgress, signal);
}

export function uploadPoster(id: string, poster: Blob): Promise<VideoInfo> {
  return send<VideoInfo>('POST', `/api/videos/${encodeURIComponent(id)}/poster`, poster, 'image/jpeg');
}

export function deleteVideo(id: string): Promise<{ ok: true }> {
  return send('DELETE', `/api/videos/${encodeURIComponent(id)}`, null, null);
}

function send<T>(
  method: string,
  path: string,
  body: Blob | null,
  contentType: string | null,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, serverHttpOrigin() + path);
    if (contentType) xhr.setRequestHeader('content-type', contentType);
    if (onProgress) {
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress(e.loaded / e.total);
      };
    }
    xhr.onload = () => {
      let data: unknown = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        /* non-JSON error page */
      }
      if (xhr.status >= 200 && xhr.status < 300) return resolve(data as T);
      const message = (data as { error?: string } | null)?.error ?? `Server responded ${xhr.status}.`;
      reject(new Error(message));
    };
    xhr.onerror = () => reject(new Error('Network error while talking to the server.'));
    xhr.onabort = () => reject(new UploadAbortedError('Upload cancelled.'));
    signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(body);
  });
}

export function validateFile(file: File): string | null {
  if (!mimeTypeOf(file)) return 'Unsupported file type. Use MP4, WebM, MOV or Ogg video.';
  if (file.size > UPLOAD_LIMITS.MAX_BYTES) return `File is larger than the ${formatBytes(UPLOAD_LIMITS.MAX_BYTES)} limit.`;
  if (file.size === 0) return 'The file is empty.';
  return null;
}

/** "My Clip_final.mp4" -> "My Clip_final" */
export function titleFromFileName(name: string): string {
  const base = name.replace(/\.[^.]+$/, '').trim();
  return (base || 'Untitled video').slice(0, UPLOAD_LIMITS.MAX_TITLE_LENGTH);
}
