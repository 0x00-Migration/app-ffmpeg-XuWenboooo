import { mkdir, open, rm, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const vendor = fileURLToPath(new URL('./vendor/bin/', import.meta.url));
if (!process.env.ACDE_APP_DATA) throw new Error('Missing ACDE_APP_DATA');
const workspace = join(process.env.ACDE_APP_DATA, 'ffmpeg-' + crypto.randomUUID());
await mkdir(workspace, { mode: 0o700, recursive: true });

const chunkSize = 4 * 1024 * 1024;
const mediaLimit = 20 * 1024 * 1024 * 1024;
const uploads = new Map<string, Upload>();
const media = new Map<string, Media>();
const jobs = new Map<string, Job>();
const children = new Set<ReturnType<typeof swapProcess>>();
const allowedFormats = 'mov,matroska,webm,avi,mpeg,mpegts,flv,ogg,asf,mxf,mp3';
const labels = { convert: '转码', trim: '剪辑', audio: '音频提取' };
type Mode = keyof typeof labels;

interface BaseFile { id: string; path: string; bytes: number }
interface Upload extends BaseFile { name: string; received: number; busy: boolean }
interface Stream {
  index: number;
  codec_type: string;
  codec_name: string;
  duration?: string;
  width?: number;
  height?: number;
  channels?: number;
  sample_rate?: string;
  disposition?: { attached_pic?: number };
}
interface MediaInfo {
  duration: number;
  format: string;
  video: Stream | null;
  audio: Stream | null;
}
interface Media extends BaseFile {
  name: string;
  kind: 'source' | 'webm' | 'mp3';
  owner: string;
  metadata: MediaInfo;
}
interface Job {
  id: string;
  source: string;
  mode: Mode;
  duration: number;
  start: number;
  state: 'running' | 'cancelling' | 'cancelled' | 'complete' | 'failed';
  percent: number;
  outTimeUs: number;
  progressEvents: { outTimeUs: number; at: number; phase: string }[];
  kill?: () => void;
  media?: Media;
  error?: string;
}

class AppError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

const apiJson = (data: unknown, status = 200) => Response.json(data, {
  status, headers: { 'Cache-Control': 'no-store' }
});
const clean = (path: string) => rm(path, { force: true }).catch(error => console.error(error));
const fail = (message: string, status?: number): never => { throw new AppError(message, status); };

function swapProcess(name: 'ffmpeg' | 'ffprobe', args: string[]) {
  return Bun.spawn([join(vendor, name), ...args], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, LC_ALL: 'C' }
  });
}

function launch(name: 'ffmpeg' | 'ffprobe', args: string[]) {
  const child = swapProcess(name, args);
  children.add(child);
  void child.exited.finally(() => children.delete(child));
  return child;
}

function stop(child: ReturnType<typeof swapProcess>) {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  const timer = setTimeout(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  }, 2000);
  void child.exited.finally(() => clearTimeout(timer));
}

function demux(item: BaseFile) {
  return ['-protocol_whitelist', 'file', '-format_whitelist', allowedFormats, '-i', item.path];
}

async function errorOutput(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let tail = '';
  for await (const part of stream) tail = (tail + decoder.decode(part, { stream: true })).slice(-1800);
  return (tail + decoder.decode()).trim();
}

async function inspect(item: BaseFile, signal?: AbortSignal): Promise<MediaInfo> {
  const child = launch('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration,format_name:stream=index,codec_type,codec_name,duration,width,height,channels,sample_rate:stream_disposition=attached_pic',
    '-of', 'json', ...demux(item)
  ]);
  const abort = () => stop(child);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timer = setTimeout(abort, 60000);
  try {
    const [output, diagnostic, code] = await Promise.all([
      new Response(child.stdout).text(), errorOutput(child.stderr), child.exited
    ]);
    if (code !== 0) fail('无法读取媒体信息。' + (diagnostic ? '\n' + diagnostic : ''), 422);
    const document = JSON.parse(output) as {
      streams?: Stream[];
      format?: { duration?: string; format_name?: string };
    };
    const streams = document.streams ?? [];
    const video = streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic) ?? null;
    const audio = streams.find(stream => stream.codec_type === 'audio') ?? null;
    const times = [document.format?.duration, video?.duration, audio?.duration].map(Number);
    const duration = times.find(value => Number.isFinite(value) && value > 0) ?? 0;
    return { duration, video, audio, format: document.format?.format_name ?? '' };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

function publicMedia({ id, name, kind, bytes, metadata }: Media) {
  return { id, name, kind, bytes, metadata, url: kind === 'source' ? null : '/api/media/' + id };
}

function publicJob(job: Job) {
  return {
    id: job.id, mode: job.mode, state: job.state, duration: job.duration, percent: job.percent,
    outTimeUs: job.outTimeUs, progressEvents: job.progressEvents, error: job.error,
    media: job.media && publicMedia(job.media)
  };
}

async function startUpload(request: Request) {
  const { name, size } = await request.json();
  if (typeof name !== 'string' || !name.trim() || name.length > 255 || /[\\/\u0000-\u001f]/.test(name)) {
    fail('文件名无法识别。');
  }
  if (!Number.isSafeInteger(size) || size <= 0 || size > mediaLimit) fail('请选择大小在 20 GiB 以内的视频。', 413);
  const id = crypto.randomUUID();
  const path = join(workspace, id + '.input');
  await (await open(path, 'wx', 0o600)).close();
  uploads.set(id, { id, name, path, bytes: size, received: 0, busy: false });
  return apiJson({ id, chunkSize }, 201);
}

async function appendUpload(request: Request, upload: Upload, url: URL) {
  const offset = url.searchParams.get('offset');
  if (offset !== String(upload.received) || upload.busy) fail('导入位置已变更，请重新选择视频。', 409);
  const body = request.body;
  if (!body || upload.received === upload.bytes) fail('上传数据为空或文件已接收。');
  upload.busy = true;
  const start = upload.received;
  let position = start;
  try {
    const file = await open(upload.path, 'r+');
    try {
      for await (const chunk of body) {
        if (position + chunk.byteLength > Math.min(start + chunkSize, upload.bytes)) {
          fail('导入数据超过声明大小。', 413);
        }
        let written = 0;
        while (written < chunk.byteLength) {
          const result = await file.write(chunk, written, chunk.byteLength - written, position);
          if (!result.bytesWritten) throw new Error('Empty filesystem write');
          position += result.bytesWritten;
          written += result.bytesWritten;
        }
      }
      if (start === position || request.signal.aborted) fail('导入已中断。');
      upload.received = position;
    } catch (error) {
      await file.truncate(start);
      throw error;
    } finally {
      await file.close();
    }
  } finally {
    upload.busy = false;
  }
  return apiJson({ received: upload.received });
}

async function completeUpload(request: Request, upload: Upload) {
  if (upload.busy || upload.received !== upload.bytes) fail('视频还在导入，请稍候。', 409);
  upload.busy = true;
  try {
    const metadata = await inspect(upload, request.signal);
    if (!metadata.video) fail('所选文件没有可用的视频轨。', 422);
    if (!metadata.duration) fail('无法识别视频时长。', 422);
    const item: Media = {
      id: upload.id, path: upload.path, bytes: upload.bytes, name: upload.name,
      kind: 'source', owner: upload.id, metadata
    };
    media.set(item.id, item);
    return apiJson(publicMedia(item), 201);
  } finally {
    uploads.delete(upload.id);
    if (!media.has(upload.id)) await clean(upload.path);
  }
}

async function collectProgress(job: Job, stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let pending = '';
  let time = 0;
  for await (const part of stream) {
    pending += decoder.decode(part, { stream: true });
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const raw of lines) {
      const line = raw.trimEnd();
      if (line.startsWith('out_time_us=')) {
        const value = Number(line.slice(12));
        if (Number.isFinite(value)) time = Math.max(time, value);
      }
      if (!line.startsWith('progress=')) continue;
      job.outTimeUs = time;
      job.percent = Math.min(99, Math.floor(time / (job.duration * 1e6) * 100));
      job.progressEvents.push({ outTimeUs: time, at: Date.now(), phase: line.slice(9) });
      if (job.progressEvents.length > 256) job.progressEvents.shift();
    }
  }
}

async function execute(job: Job, input: Media) {
  const kind = job.mode === 'audio' ? 'mp3' : 'webm';
  const path = join(workspace, job.id + '.' + kind);
  const target = { id: job.id, path, bytes: 0 };
  try {
    const head = ['-hide_banner', '-v', 'error', '-nostdin', '-n', '-stats_period', '0.15', '-progress', 'pipe:1', '-threads', '2'];
    const seek = job.mode === 'trim' ? ['-ss', String(job.start)] : [];
    const length = job.mode === 'trim' ? ['-t', String(job.duration)] : [];
    const sound = input.metadata.audio ? ['-map', '0:' + input.metadata.audio.index] : [];
    const codecs = kind === 'mp3'
      ? [...sound, '-vn', '-c:a', 'libmp3lame', '-b:a', '192k']
      : ['-map', '0:' + input.metadata.video!.index, ...sound, '-c:v', 'libvpx-vp9', '-threads', '4',
        '-deadline', 'good', '-cpu-used', '5', '-row-mt', '1', '-crf', '32', '-b:v', '0',
        '-pix_fmt', 'yuv420p', '-c:a', 'libopus', '-b:a', '128k'];
    const child = launch('ffmpeg', [
      ...head, ...seek, ...demux(input), ...length, ...codecs, '-map_metadata', '-1', '-map_chapters', '-1', path
    ]);
    job.kill = () => stop(child);
    const [code, diagnostic] = await Promise.all([
      child.exited, errorOutput(child.stderr), collectProgress(job, child.stdout)
    ]);
    if (job.state === 'cancelling') return;
    if (code !== 0) fail(labels[job.mode] + '失败。' + (diagnostic ? '\n' + diagnostic : ''), 422);
    const size = await stat(path);
    if (job.state !== 'running') return;
    const suffix = { convert: '-webm', trim: '-片段', audio: '-音频' }[job.mode];
    const stem = input.name.replace(/\.[^.]+$/, '') || '视频';
    const inspection = new AbortController();
    job.kill = () => inspection.abort();
    const metadata = await inspect(target, inspection.signal);
    if (job.state !== 'running') return;
    const output: Media = {
      ...target, bytes: size.size, name: stem + suffix + '.' + kind, kind, owner: input.id, metadata
    };
    media.set(output.id, output);
    Object.assign(job, { state: 'complete', percent: 100, media: output });
  } catch (error) {
    if (job.state === 'running') {
      job.state = 'failed';
      job.error = error instanceof AppError ? error.message : labels[job.mode] + '失败，请检查文件和可用空间。';
      if (!(error instanceof AppError)) console.error(error);
    }
  } finally {
    job.kill = undefined;
    if (job.state !== 'complete') await clean(path);
    if (job.state === 'cancelling') job.state = 'cancelled';
  }
}

async function startJob(request: Request) {
  const { id, mode, start, end } = await request.json();
  if (mode !== 'convert' && mode !== 'trim' && mode !== 'audio') fail('未知的媒体操作。');
  const input = media.get(id);
  if (!input || input.kind !== 'source') return fail('请先选择视频。', 404);
  if (Array.from(jobs.values()).some(job => job.state === 'running' || job.state === 'cancelling')) {
    fail('已有任务正在运行。', 409);
  }
  if (mode === 'audio' && !input.metadata.audio) fail('这个视频没有可提取的音轨。', 422);
  if (mode === 'trim' && (typeof start !== 'number' || typeof end !== 'number' ||
    !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > input.metadata.duration + 0.001)) {
    fail('请输入有效的起止时间，结束时间不能超过视频时长。');
  }
  const job: Job = {
    id: crypto.randomUUID(), source: input.id, mode, start: mode === 'trim' ? start : 0,
    duration: mode === 'trim' ? Math.min(end, input.metadata.duration) - start : input.metadata.duration,
    state: 'running', percent: 0, outTimeUs: 0, progressEvents: []
  };
  if (!(job.duration > 0)) fail('剪辑时长须大于零。');
  jobs.set(job.id, job);
  void execute(job, input);
  return apiJson(publicJob(job), 202);
}

function serveMedia(request: Request, item: Media) {
  const header = request.headers.get('range');
  const file = Bun.file(item.path);
  const headers = new Headers({
    'Content-Type': item.kind === 'mp3' ? 'audio/mpeg' : 'video/webm',
    'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store'
  });
  const isHead = request.method === 'HEAD';
  if (!header) {
    headers.set('Content-Length', String(item.bytes));
    return new Response(isHead ? null : file, { headers });
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  const suffix = match && !match[1] && Boolean(match[2]);
  const start = match && (suffix || match[1])
    ? suffix ? Math.max(0, item.bytes - Number(match[2])) : Number(match[1])
    : NaN;
  const end = match?.[2] && !suffix ? Math.min(Number(match[2]), item.bytes - 1) : item.bytes - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
    headers.set('Content-Range', 'bytes */' + item.bytes);
    return new Response(null, { status: 416, headers });
  }
  headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + item.bytes);
  headers.set('Content-Length', String(end - start + 1));
  return new Response(isHead ? null : file.slice(start, end + 1), { status: 206, headers });
}

async function discard(item: Media) {
  const related = [...jobs.values()].filter(job => job.source === item.id || job.media?.id === item.id);
  if (related.some(job => job.state === 'running' || job.state === 'cancelling')) {
    fail('当前文件仍在使用。', 409);
  }
  const files = [...media.values()].filter(file => file.id === item.id || file.owner === item.id);
  for (const file of files) media.delete(file.id);
  for (const job of related) jobs.delete(job.id);
  await Promise.all(files.map(file => clean(file.path)));
  return new Response(null, { status: 204 });
}

let closed = false;
const server = Bun.serve({
  port: Number(process.env.PORT || 3000),
  maxRequestBodySize: chunkSize + 64 * 1024,
  idleTimeout: 120,
  async fetch(request) {
    if (closed) return apiJson({ error: '工作台即将关闭。' }, 503);
    const url = new URL(request.url);
    const [, prefix, resource, id, action, ...extra] = url.pathname.split('/');
    const method = request.method;
    try {
      if (prefix !== 'api' || extra.length) return apiJson({ error: '操作不存在。' }, 404);
      if (resource === 'health' && !id && method === 'GET') return apiJson({ ok: true, version: '1.0.0' });
      if (resource === 'uploads' && !id && method === 'POST') return await startUpload(request);
      if (resource === 'jobs' && !id && method === 'POST') return await startJob(request);
      if (resource === 'uploads' && id) {
        const upload = uploads.get(id);
        if (!upload) return apiJson({ error: '导入会话已结束。' }, 404);
        if (action === 'append' && method === 'POST') return await appendUpload(request, upload, url);
        if (action === 'complete' && method === 'POST') return await completeUpload(request, upload);
        if (!action && method === 'DELETE' && !upload.busy) {
          uploads.delete(id);
          await clean(upload.path);
          return new Response(null, { status: 204 });
        }
        if (!action && method === 'DELETE') return apiJson({ error: '导入仍在结束。' }, 409);
      }
      if (resource === 'jobs' && id && !action) {
        const job = jobs.get(id);
        if (!job) return apiJson({ error: '任务已结束或不存在。' }, 404);
        if (method === 'GET') return apiJson(publicJob(job));
        if (method === 'DELETE') {
          if (job.state === 'running') {
            job.state = 'cancelling';
            job.kill?.();
          }
          return apiJson(publicJob(job));
        }
      }
      if (resource === 'media' && id && !action) {
        const item = media.get(id);
        if (!item) return apiJson({ error: '媒体不存在或已被移除。' }, 404);
        if (method === 'DELETE') return await discard(item);
        if (item.kind !== 'source' && (method === 'GET' || method === 'HEAD')) return serveMedia(request, item);
      }
      return apiJson({ error: '操作不存在。' }, 404);
    } catch (error) {
      if (error instanceof AppError) return apiJson({ error: error.message }, error.status);
      if (error instanceof SyntaxError) return apiJson({ error: '请求数据无效。' }, 400);
      console.error(error);
      return apiJson({ error: '媒体处理服务暂时不可用，请检查可用磁盘空间后重试。' }, 500);
    }
  }
});

async function shutdown() {
  if (closed) return;
  closed = true;
  for (const job of jobs.values()) if (job.state === 'running') job.state = 'cancelling';
  const active = [...children];
  for (const child of active) stop(child);
  await Promise.allSettled(active.map(child => child.exited));
  await server.stop(true);
  await rm(workspace, { recursive: true, force: true });
  process.exit(0);
}

process.once('SIGTERM', () => void shutdown());
process.once('SIGINT', () => void shutdown());
