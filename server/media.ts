import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, type ReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UPLOAD_LIMITS, UPLOAD_TYPES, type VideoInfo } from '../shared/videos.js';
import { SECURITY_HEADERS } from './headers.js';

export class UploadError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface MediaLibraryOptions {
  dir?: string;
  maxBytes?: number;
  /** Uploads kept at most; the oldest one not on air is evicted beyond this. */
  maxItems?: number;
  /** Total bytes kept at most; same eviction rule. */
  maxTotalBytes?: number;
}

const FILE_RE = /^u-[a-z0-9]{10}\.(mp4|m4v|webm|mov|ogv|jpg)$/;
const CONTENT_TYPES: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ogv: 'video/ogg',
  jpg: 'image/jpeg',
};

/**
 * Uploaded videos, stored on the server's disk next to a JSON sidecar each, so
 * the catalog can be rebuilt after a process restart when the disk survives.
 * (On Render's free tier the disk is ephemeral, which the README calls out.)
 *
 * Files are streamed to disk, never buffered in memory, and are only published
 * after the whole body arrived, passed the size limit and the container
 * signature check.
 */
export class MediaLibrary {
  readonly dir: string;
  private readonly maxBytes: number;
  private readonly maxItems: number;
  private readonly maxTotalBytes: number;
  private readonly items = new Map<string, VideoInfo>();
  readonly ready: Promise<void>;

  constructor(opts: MediaLibraryOptions = {}) {
    this.dir = opts.dir ?? process.env.UPLOAD_DIR ?? join(tmpdir(), 'syncdeck-uploads');
    this.maxBytes = opts.maxBytes ?? UPLOAD_LIMITS.MAX_BYTES;
    this.maxItems = opts.maxItems ?? 12;
    this.maxTotalBytes = opts.maxTotalBytes ?? 1024 * 1024 * 1024;
    this.ready = this.load();
  }

  private async load() {
    await mkdir(this.dir, { recursive: true });
    for (const name of await readdir(this.dir)) {
      if (name.endsWith('.part')) {
        await unlink(join(this.dir, name)).catch(() => {});
      } else if (name.endsWith('.json')) {
        try {
          const info = JSON.parse(await readFile(join(this.dir, name), 'utf8')) as VideoInfo;
          await stat(join(this.dir, fileOf(info)));
          this.items.set(info.id, info);
        } catch {
          /* orphaned sidecar */
        }
      }
    }
  }

  list(): VideoInfo[] {
    return [...this.items.values()].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  }

  get(id: string): VideoInfo | undefined {
    return this.items.get(id);
  }

  /**
   * Streams the request body to disk as a new upload. `protectedId` (the video
   * currently on air) is never evicted to make room.
   */
  async add(
    req: IncomingMessage,
    meta: { title: string; durationMs: number; mimeType: string },
    protectedId: string | null,
  ): Promise<VideoInfo> {
    await this.ready;
    const ext = UPLOAD_TYPES[meta.mimeType];
    if (!ext) throw new UploadError(415, 'Unsupported file type. Use MP4, WebM, MOV or Ogg video.');
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > this.maxBytes) throw new UploadError(413, tooLarge(this.maxBytes));

    const id = `u-${randomId()}`;
    const finalPath = join(this.dir, `${id}${ext}`);
    const partPath = `${finalPath}.part`;
    const size = await this.streamToFile(req, partPath, this.maxBytes, (head) => {
      if (!looksLikeVideo(head, meta.mimeType)) {
        throw new UploadError(415, 'The file content does not look like a video of the declared type.');
      }
    });
    if (size === 0) {
      await unlink(partPath).catch(() => {});
      throw new UploadError(400, 'The upload was empty.');
    }
    await rename(partPath, finalPath);

    const info: VideoInfo = {
      id,
      title: meta.title,
      src: `/api/media/${id}${ext}`,
      poster: null,
      durationMs: Math.round(meta.durationMs),
      description: `${formatBytes(size)} · uploaded`,
      kind: 'upload',
      sizeBytes: size,
      mimeType: meta.mimeType,
      createdAt: Date.now(),
    };
    await this.persist(info);
    this.items.set(id, info);
    await this.evict(new Set([id, ...(protectedId ? [protectedId] : [])]));
    return info;
  }

  async setPoster(id: string, req: IncomingMessage): Promise<VideoInfo> {
    await this.ready;
    const info = this.items.get(id);
    if (!info) throw new UploadError(404, 'No such upload.');
    const finalPath = join(this.dir, `${id}.jpg`);
    const partPath = `${finalPath}.part`;
    await this.streamToFile(req, partPath, UPLOAD_LIMITS.MAX_POSTER_BYTES, (head) => {
      if (!(head[0] === 0xff && head[1] === 0xd8)) throw new UploadError(415, 'Poster must be a JPEG.');
    });
    await rename(partPath, finalPath);
    // Versioned URL: files are served as immutable, so a replaced poster must
    // get a new URL or browsers would keep showing the cached one.
    const next = { ...info, poster: `/api/media/${id}.jpg?v=${Date.now().toString(36)}` };
    await this.persist(next);
    this.items.set(id, next);
    return next;
  }

  async remove(id: string): Promise<boolean> {
    const info = this.items.get(id);
    if (!info) return false;
    this.items.delete(id);
    await Promise.all(
      [fileOf(info), `${id}.jpg`, `${id}.json`].map((f) => unlink(join(this.dir, f)).catch(() => {})),
    );
    return true;
  }

  /** Serves an uploaded file with HTTP range support (needed for seeking). */
  async serve(req: IncomingMessage, res: ServerResponse, file: string): Promise<void> {
    if (!FILE_RE.test(file)) return void res.writeHead(404, SECURITY_HEADERS).end();
    const path = join(this.dir, file);
    let size: number;
    try {
      size = (await stat(path)).size;
    } catch {
      return void res.writeHead(404, SECURITY_HEADERS).end();
    }
    const type = CONTENT_TYPES[file.split('.').pop()!] ?? 'application/octet-stream';
    const headers = {
      ...SECURITY_HEADERS,
      'content-type': type,
      'accept-ranges': 'bytes',
      // IDs are random and never reused, so a file never changes.
      'cache-control': 'public, max-age=31536000, immutable',
      'access-control-allow-origin': '*',
    };
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (range && (range[1] || range[2])) {
      let start: number;
      let end: number;
      if (range[1]) {
        start = Number(range[1]);
        end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      } else {
        start = Math.max(0, size - Number(range[2])); // suffix range: last N bytes
        end = size - 1;
      }
      if (start > end || start >= size) {
        return void res.writeHead(416, { ...SECURITY_HEADERS, 'content-range': `bytes */${size}` }).end();
      }
      res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
      if (req.method === 'HEAD') return void res.end();
      pipeFile(createReadStream(path, { start, end }), res);
      return;
    }
    res.writeHead(200, { ...headers, 'content-length': size });
    if (req.method === 'HEAD') return void res.end();
    pipeFile(createReadStream(path), res);
  }

  // ------------------------------------------------------------ internals

  private streamToFile(
    req: IncomingMessage,
    path: string,
    limit: number,
    checkHead: (head: Buffer) => void,
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      const out = createWriteStream(path);
      let size = 0;
      let head: Buffer | null = Buffer.alloc(0);
      let failed = false;
      const fail = (err: unknown) => {
        if (failed) return;
        failed = true;
        req.unpipe(out);
        req.resume(); // drain so the response can still be sent
        out.destroy();
        unlink(path).catch(() => {});
        reject(err instanceof UploadError ? err : new UploadError(400, 'Upload interrupted.'));
      };
      req.on('data', (chunk: Buffer) => {
        if (failed) return;
        size += chunk.length;
        if (size > limit) return fail(new UploadError(413, tooLarge(limit)));
        if (head) {
          head = Buffer.concat([head, chunk]);
          if (head.length >= 16) {
            try {
              checkHead(head);
            } catch (err) {
              return fail(err);
            }
            head = null;
          }
        }
        if (!out.write(chunk)) {
          req.pause();
          out.once('drain', () => req.resume());
        }
      });
      req.on('end', () => {
        if (failed) return;
        if (head && head.length > 0) {
          try {
            checkHead(Buffer.concat([head, Buffer.alloc(16)]));
          } catch (err) {
            return fail(err);
          }
        }
        out.end(() => resolve(size));
      });
      req.on('aborted', () => fail(new UploadError(400, 'Upload aborted.')));
      req.on('error', fail);
      out.on('error', fail);
    });
  }

  private async persist(info: VideoInfo) {
    await writeFile(join(this.dir, `${info.id}.json`), JSON.stringify(info));
  }

  private async evict(keep: Set<string>) {
    const total = () => [...this.items.values()].reduce((n, v) => n + (v.sizeBytes ?? 0), 0);
    const oldestFirst = [...this.items.values()].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
    for (const v of oldestFirst) {
      if (this.items.size <= this.maxItems && total() <= this.maxTotalBytes) break;
      if (!keep.has(v.id)) await this.remove(v.id);
    }
  }
}

/**
 * Checks the container signature, so a renamed text file or image is refused
 * before it is published to every Display.
 */
export function looksLikeVideo(head: Buffer, mimeType: string): boolean {
  switch (mimeType) {
    case 'video/mp4':
    case 'video/x-m4v':
    case 'video/quicktime': {
      // ISO BMFF / QuickTime: a box type at offset 4 (ftyp, or for older .mov
      // files a moov/mdat/wide/free/skip box first).
      const box = head.subarray(4, 8).toString('latin1');
      return ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].includes(box);
    }
    case 'video/webm':
      return head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3; // EBML
    case 'video/ogg':
      return head.subarray(0, 4).toString('latin1') === 'OggS';
    default:
      return false;
  }
}

/**
 * The file can vanish between stat() and the read (deleted or evicted while
 * someone streams it). An unhandled stream error would crash the process, so
 * the error is logged and only this response is aborted.
 */
function pipeFile(stream: ReadStream, res: ServerResponse) {
  stream.on('error', (err) => {
    console.error('[media] read failed', err.message);
    res.destroy();
  });
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

function fileOf(info: VideoInfo): string {
  return info.src.split('/').pop()!;
}

function randomId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from(randomBytes(10), (b) => alphabet[b % alphabet.length]).join('');
}

export function formatBytes(n: number): string {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function tooLarge(limit: number) {
  return `File is larger than the ${formatBytes(limit)} limit.`;
}
