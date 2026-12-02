import { mkdir, open, rm, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import manifest from './package.json';

const vendor = fileURLToPath(new URL('./vendor/bin/', import.meta.url));
if (!process.env.ACDE_APP_DATA) throw new Error('Missing ACDE_APP_DATA');
const workspace = join(process.env.ACDE_APP_DATA, 'ffmpeg-' + crypto.randomUUID());
await mkdir(workspace, { mode: 0o700, recursive: true });

const chunkSize = 4 * 1024 * 1024;
const mediaLimit = 20 * 1024 * 1024 * 1024;
const uploads = new Map<string, Upload>();
const media = new Map<string, Media>();
const jobs = new Map<string, Job>();
const batches = new Map<string, Batch>();
const children = new Set<ReturnType<typeof swapProcess>>();
const allowedFormats = 'mov,matroska,webm,avi,mpeg,mpegts,flv,ogg,asf,mxf,mp3';
const labels = { convert: '转码', trim: '剪辑', audio: '音频提取', budget: '预算压缩', scene: '场景检测', loudness: '响度标准化' };
type Mode = keyof typeof labels;
type Phase = 'queued' | 'running' | 'cancelling' | 'cancelled' | 'complete' | 'failed';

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
  state: Phase;
  percent: number;
  outTimeUs: number;
  progressEvents: { outTimeUs: number; at: number; phase: string }[];
  kill?: () => void;
  media?: Media;
  error?: string;
  budgetBytes?: number;
  threshold?: number;
  targetLufs?: number;
  result?: Record<string, unknown>;
}
interface Batch { id: string; state: Phase; tasks: { job: Job; input: Media }[] }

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

async function errorOutput(stream: ReadableStream<Uint8Array>, onLine?: (line: string) => void) {
  const decoder = new TextDecoder();
  let tail = '';
  let line = '';
  function read(value: string) {
    tail = (tail + value).slice(onLine ? -8000 : -1800);
    if (!onLine) return;
    const lines = (line + value).split(/\r?\n/);
    line = (lines.pop() ?? '').slice(-8000);
    for (const item of lines) onLine(item);
  }
  for await (const part of stream) read(decoder.decode(part, { stream: true }));
  read(decoder.decode());
  if (line) onLine?.(line);
  return tail.trim();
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
    media: job.media && media.has(job.media.id) ? publicMedia(job.media) : undefined,
    result: job.result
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

async function collectProgress(job: Job, stream: ReadableStream<Uint8Array>, start: number, width: number) {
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
      job.percent = Math.max(job.percent, Math.min(99, start + Math.floor(Math.min(1, time / (job.duration * 1e6)) * width)));
      job.progressEvents.push({ outTimeUs: time, at: Date.now(), phase: line.slice(9) });
      if (job.progressEvents.length > 256) job.progressEvents.shift();
    }
  }
}

const audioMap = (input: Media) => input.metadata.audio ? ['-map', '0:' + input.metadata.audio.index] : [];
const videoMap = (input: Media) => ['-map', '0:' + input.metadata.video!.index];
const vp9 = ['-c:v', 'libvpx-vp9', '-threads', '4', '-deadline', 'good', '-cpu-used', '5', '-row-mt', '1'];
const stripMetadata = ['-map_metadata', '-1', '-map_chapters', '-1'];

async function runPass(job: Job, args: string[], start = 0, width = 100, onLine?: (line: string) => void) {
  const child = launch('ffmpeg', [
    '-hide_banner', '-v', onLine ? 'info' : 'error', '-nostats', '-nostdin', '-n',
    '-stats_period', '0.15', '-progress', 'pipe:1', '-threads', '2', ...args
  ]);
  job.kill = () => stop(child);
  const [code, diagnostic] = await Promise.all([
    child.exited, errorOutput(child.stderr, onLine), collectProgress(job, child.stdout, start, width)
  ]);
  if (job.state === 'running' && code !== 0) fail(labels[job.mode] + '失败。' + (diagnostic ? '\n' + diagnostic : ''), 422);
  return diagnostic;
}

async function detectScenes(job: Job, input: Media) {
  const cuts: { time: number; score: number }[] = [];
  let limitReached = false;
  await runPass(job, [
    ...demux(input), ...videoMap(input), '-an',
    '-vf', 'setpts=PTS-STARTPTS,scdet=t=' + job.threshold, '-f', 'null', '-'
  ], 0, 100, line => {
    const match = /lavfi\.scd\.score:\s*([\d.]+),\s*lavfi\.scd\.time:\s*([\d.]+)/.exec(line);
    if (!match) return;
    const [score, time] = match.slice(1).map(Number);
    if (!(time > 0 && time < job.duration)) return;
    if (cuts.length >= 500) { limitReached = true; return; }
    if (cuts.at(-1)?.time === time) return;
    cuts.push({ time, score });
  });
  if (job.state !== 'running') return;
  if (limitReached) fail('检测到超过 500 个切换，请提高场景阈值后重试。', 422);
  const boundaries = [0, ...cuts.map(cut => cut.time), job.duration];
  job.result = {
    threshold: job.threshold, cuts,
    scenes: boundaries.slice(0, -1).map((start, index) => ({ start, end: boundaries[index + 1] }))
  };
  Object.assign(job, { state: 'complete', percent: 100 });
}

async function compressToBudget(job: Job, input: Media, path: string) {
  const budget = job.budgetBytes!;
  const available = Math.floor((budget - Math.max(4096, budget * .05)) * 8 / job.duration);
  const soundRate = input.metadata.audio ? Math.min(48000, Math.max(6000, Math.floor(available * .25))) : 0;
  let videoRate = available - soundRate;
  if (videoRate < 6000) fail('所设上限过小，无法保留完整时长。请增大上限。', 422);
  const attempts: { videoBitrate: number; bytes: number }[] = [];
  job.result = { limitBytes: budget, attempts };
  const sound = soundRate ? [...audioMap(input), '-c:a', 'libopus', '-ac', '1', '-b:a', String(soundRate), '-vbr', 'off'] : ['-an'];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await runPass(job, [
      ...demux(input), ...videoMap(input), ...sound, ...vp9,
      '-b:v', String(videoRate), '-maxrate', String(videoRate), '-bufsize', String(videoRate * 2),
      '-pix_fmt', 'yuv420p', ...stripMetadata, path
    ], attempt * 24, 24);
    if (job.state !== 'running') return;
    const { size } = await stat(path);
    attempts.push({ videoBitrate: videoRate, bytes: size });
    if (size <= budget) return;
    await clean(path);
    const audioBytes = soundRate * job.duration / 8;
    videoRate = Math.floor(videoRate * Math.min(.8, (budget - audioBytes) / Math.max(1, size - audioBytes) * .9));
    if (videoRate < 6000) break;
  }
  if (job.state === 'running') fail('四轮以内未能在保留完整时长时满足上限。请增大预算。', 422);
}

function loudnessStats(log: string) {
  const match = /\{\s*"input_i"\s*:[^{}]+\}/g;
  const stats = [...log.matchAll(match)].at(-1)?.[0];
  if (!stats) fail('FFmpeg 未返回响度测量。', 422);
  const values = JSON.parse(stats);
  const result = { integrated: Number(values.input_i), peak: Number(values.input_tp), range: Number(values.input_lra),
    threshold: Number(values.input_thresh), offset: Number(values.target_offset) };
  if (!Object.values(result).every(Number.isFinite)) fail('音轨接近静音或过短，无法计算有效响度。', 422);
  return result;
}

async function normalizeLoudness(job: Job, input: Media, target: BaseFile) {
  const filter = `loudnorm=I=${job.targetLufs}:LRA=11:TP=-1.5`;
  const info = () => {};
  const analysis = await runPass(job, [
    ...demux(input), ...audioMap(input), '-vn', '-af', filter + ':print_format=json', '-f', 'null', '-'
  ], 0, 30, info);
  if (job.state !== 'running') return;
  const measured = loudnessStats(analysis);
  const parameters = `:measured_I=${measured.integrated}:measured_LRA=${measured.range}:measured_TP=${measured.peak}:measured_thresh=${measured.threshold}:offset=${measured.offset}:linear=true`;
  await runPass(job, [
    ...demux(input), ...audioMap(input), '-vn', '-af', filter + parameters,
    '-ar', '48000', '-c:a', 'libmp3lame', '-b:a', '192k', ...stripMetadata, target.path
  ], 30, 48);
  if (job.state !== 'running') return;
  const normalized = await runPass(job, [
    ...demux(target), '-vn', '-af', filter + ':print_format=json', '-f', 'null', '-'
  ], 78, 20, info);
  if (job.state !== 'running') return;
  job.result = { targetLufs: job.targetLufs, input: measured, output: loudnessStats(normalized) };
}

async function execute(job: Job, input: Media) {
  const kind = job.mode === 'audio' || job.mode === 'loudness' ? 'mp3' : 'webm';
  const path = join(workspace, job.id + '.' + kind);
  const target = { id: job.id, path, bytes: 0 };
  try {
    if (job.mode === 'scene') { await detectScenes(job, input); return; }
    if (job.mode === 'budget') await compressToBudget(job, input, path);
    else if (job.mode === 'loudness') await normalizeLoudness(job, input, target);
    else {
      const seek = job.mode === 'trim' ? ['-ss', String(job.start)] : [];
      const length = job.mode === 'trim' ? ['-t', String(job.duration)] : [];
      const sound = audioMap(input);
      const codecs = kind === 'mp3'
        ? [...sound, '-vn', '-c:a', 'libmp3lame', '-b:a', '192k']
        : [...videoMap(input), ...sound, ...vp9, '-crf', '32', '-b:v', '0',
          '-pix_fmt', 'yuv420p', '-c:a', 'libopus', '-b:a', '128k'];
      await runPass(job, [...seek, ...demux(input), ...length, ...codecs, ...stripMetadata, path]);
    }
    if (job.state !== 'running') return;
    const size = await stat(path);
    if (job.state !== 'running') return;
    const suffix = { convert: '-webm', trim: '-片段', audio: '-音频', budget: '-预算', loudness: '-标准响度' }[job.mode];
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

const pending = (state: Phase) => ['queued', 'running', 'cancelling'].includes(state);
function sourceMedia(id: unknown) {
  const input = typeof id === 'string' ? media.get(id) : undefined;
  return input?.kind === 'source' ? input : fail('请先选择视频。', 404);
}
function ensureIdle() {
  if ([...jobs.values()].some(job => pending(job.state)) || [...batches.values()].some(batch => pending(batch.state))) {
    fail('已有任务正在运行。', 409);
  }
}

function makeJob(input: Media, mode: Mode, options: Record<string, unknown>) {
  const { start, end, limitKiB, threshold, targetLufs } = options;
  if ((mode === 'audio' || mode === 'loudness') && !input.metadata.audio) fail('这个视频没有可提取的音轨。', 422);
  if (mode === 'trim' && (typeof start !== 'number' || typeof end !== 'number' ||
    !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > input.metadata.duration + 0.001)) {
    fail('请输入有效的起止时间，结束时间不能超过视频时长。');
  }
  if (mode === 'budget' && (typeof limitKiB !== 'number' || !Number.isSafeInteger(limitKiB) || limitKiB < 16 || limitKiB > mediaLimit / 1024)) {
    fail('请输入有效的大小上限（至少 16 KiB）。');
  }
  if (mode === 'scene' && (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 1 || threshold > 100)) {
    fail('请输入 1 到 100 之间的场景灵敏度阈值。');
  }
  if (mode === 'loudness' && (typeof targetLufs !== 'number' || !Number.isFinite(targetLufs) || targetLufs < -24 || targetLufs > -12)) {
    fail('请输入 -24 到 -12 LUFS 之间的目标响度。');
  }
  const job: Job = {
    id: crypto.randomUUID(), source: input.id, mode, start: mode === 'trim' ? Number(start) : 0,
    duration: mode === 'trim' ? Math.min(Number(end), input.metadata.duration) - Number(start) : input.metadata.duration,
    state: 'queued', percent: 0, outTimeUs: 0, progressEvents: [],
    budgetBytes: mode === 'budget' ? Number(limitKiB) * 1024 : undefined,
    threshold: mode === 'scene' ? Number(threshold) : undefined,
    targetLufs: mode === 'loudness' ? Number(targetLufs) : undefined
  };
  if (!(job.duration > 0)) fail('剪辑时长须大于零。');
  return job;
}

function cancel(job: Job) {
  if (job.state === 'queued') job.state = 'cancelled';
  else if (job.state === 'running') {
    job.state = 'cancelling';
    job.kill?.();
  }
}

async function startJob(request: Request) {
  const options = await request.json();
  if (!options || typeof options.mode !== 'string' || !Object.hasOwn(labels, options.mode)) fail('未知的媒体操作。');
  const input = sourceMedia(options.id);
  ensureIdle();
  const job = makeJob(input, options.mode, options);
  jobs.set(job.id, job);
  job.state = 'running';
  void execute(job, input);
  return apiJson(publicJob(job), 202);
}

function publicBatch(batch: Batch) {
  const tasks = batch.tasks.map(({job, input}) => ({ sourceId: input.id, name: input.name, ...publicJob(job) }));
  const total = tasks.reduce((sum, task) => sum + (pending(task.state) ? task.percent : 100), 0);
  return { id: batch.id, state: batch.state, tasks, percent: Math.floor(total / tasks.length) };
}

async function executeBatch(batch: Batch) {
  for (const {job, input} of batch.tasks) {
    if (job.state !== 'queued') continue;
    if (batch.state !== 'running') { cancel(job); continue; }
    job.state = 'running';
    await execute(job, input);
  }
  batch.state = batch.state === 'cancelling' ? 'cancelled' : 'complete';
}

async function startBatch(request: Request) {
  const payload = await request.json();
  const ids = payload?.ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 32 || new Set(ids).size !== ids.length) {
    fail('请选择 1 到 32 个不同的视频。');
  }
  ensureIdle();
  const tasks = ids.map(id => {
    const input = sourceMedia(id);
    return { job: makeJob(input, 'convert', {}), input };
  });
  const batch: Batch = { id: crypto.randomUUID(), state: 'running', tasks };
  batches.set(batch.id, batch);
  for (const {job} of tasks) jobs.set(job.id, job);
  void executeBatch(batch);
  return apiJson(publicBatch(batch), 202);
}

const capabilities = {
  application: manifest.name, version: manifest.version, officialActions: 'WAITING_FOR_OFFICIAL_API',
  contract: 'ffmpeg-workbench:1',
  operations: {
    probe: { method: 'POST', path: '/api/uploads/:id/complete' },
    convert: { method: 'POST', path: '/api/jobs', params: { id: 'source-id', mode: 'convert' } },
    trim: { method: 'POST', path: '/api/jobs', params: { id: 'source-id', mode: 'trim', start: 'seconds', end: 'seconds' } },
    audio: { method: 'POST', path: '/api/jobs', params: { id: 'source-id', mode: 'audio' } },
    budget: { method: 'POST', path: '/api/jobs', params: { id: 'source-id', mode: 'budget', limitKiB: 'integer' } },
    scene: { method: 'POST', path: '/api/jobs', params: { id: 'source-id', mode: 'scene', threshold: 'number' } },
    loudness: { method: 'POST', path: '/api/jobs', params: { id: 'source-id', mode: 'loudness', targetLufs: 'number' } },
    batch: { method: 'POST', path: '/api/batches', params: { ids: 'source-id[]' } }
  },
  status: { method: 'GET', paths: ['/api/jobs/:id', '/api/batches/:id'] },
  cancel: { method: 'DELETE', paths: ['/api/jobs/:id', '/api/batches/:id'] }
};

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
  if (related.some(job => pending(job.state))) {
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
      if (resource === 'health' && !id && method === 'GET') return apiJson({ ok: true, version: manifest.version });
      if (resource === 'capabilities' && !id && method === 'GET') return apiJson(capabilities);
      if (resource === 'uploads' && !id && method === 'POST') return await startUpload(request);
      if (resource === 'jobs' && !id && method === 'POST') return await startJob(request);
      if (resource === 'batches' && !id && method === 'POST') return await startBatch(request);
      if (resource === 'batches' && id && !action) {
        const batch = batches.get(id);
        if (!batch) return apiJson({ error: '批量任务不存在。' }, 404);
        if (method === 'GET') return apiJson(publicBatch(batch));
        if (method === 'DELETE') {
          if (batch.state === 'running') {
            batch.state = 'cancelling';
            for (const {job} of batch.tasks) cancel(job);
          }
          return apiJson(publicBatch(batch));
        }
      }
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
          cancel(job);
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
  for (const batch of batches.values()) if (batch.state === 'running') batch.state = 'cancelling';
  for (const job of jobs.values()) cancel(job);
  const active = [...children];
  for (const child of active) stop(child);
  await Promise.allSettled(active.map(child => child.exited));
  await server.stop(true);
  await rm(workspace, { recursive: true, force: true });
  process.exit(0);
}

process.once('SIGTERM', () => void shutdown());
process.once('SIGINT', () => void shutdown());
