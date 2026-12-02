const element = id => document.getElementById(id);
const modes = {
  convert: { running: '正在转码', done: '转码完成' },
  trim: { running: '正在剪辑', done: '剪辑完成' },
  audio: { running: '正在提取音频', done: '音频提取完成' }
};
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const video = element('preview-video');
const seek = element('seek');
const results = new Map();
let source = null;
let busy = null;
let previewId = null;

function report(message, diagnostic = '') {
  if (element('state').textContent !== message) element('state').textContent = message;
  const info = element('status-details');
  info.textContent = diagnostic;
  info.hidden = !diagnostic;
}

function displayError(error) {
  const [message, ...diagnostic] = String(error.message || error).split('\n');
  report(message, diagnostic.join('\n'));
}

function progress(percent, time = 0) {
  const bar = element('progress');
  bar.value = percent;
  bar.dataset.outTimeUs = String(time);
  element('progress-value').textContent = percent + '%';
}

function sizeText(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KiB';
  if (bytes < 1024 ** 3) return (bytes / 1024 ** 2).toFixed(1) + ' MiB';
  return (bytes / 1024 ** 3).toFixed(2) + ' GiB';
}

const secondsText = value => value.toFixed(2) + ' 秒';
const missing = value => value ?? '—';

function render() {
  element('pick').disabled = Boolean(busy);
  element('convert').disabled = !source || Boolean(busy);
  element('audio').disabled = !source?.metadata.audio || Boolean(busy);
  const trimDisabled = !source || Boolean(busy);
  for (const id of ['trim', 'trim-start', 'trim-end']) element(id).disabled = trimDisabled;
  const cancelJob = element('cancel-job');
  cancelJob.hidden = busy?.type !== 'job';
  cancelJob.disabled = !busy?.id || busy?.cancelling;
  const cancelImport = element('cancel-import');
  cancelImport.hidden = busy?.type !== 'import';
  cancelImport.disabled = busy?.controller?.signal.aborted ?? false;

  element('results-empty').hidden = results.size > 0;
  for (const mode of Object.keys(modes)) {
    const result = results.get(mode);
    element('output-' + mode).hidden = !result;
    element('save-' + mode).disabled = !result || Boolean(busy);
    if (!result) continue;
    const name = element('output-name-' + mode);
    name.textContent = result.name;
    name.title = result.name;
    element('output-meta-' + mode).textContent = secondsText(result.metadata.duration) + ' · ' + sizeText(result.bytes);
  }
}

async function call(path, init = {}) {
  const response = await fetch(path, { cache: 'no-store', ...init });
  if (response.ok) return response;
  const data = await response.json().catch(() => null);
  const error = new Error(data?.error || '媒体处理服务返回错误（' + response.status + '）。');
  error.status = response.status;
  throw error;
}

const json = async (path, init) => (await call(path, init)).json();
const send = (path, data, signal) => json(path, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), signal
});
const remove = path => call(path, { method: 'DELETE' });

function updateSource(item) {
  const { metadata } = item;
  source = item;
  element('filename').textContent = item.name;
  element('filename').title = item.name + ' · ' + sizeText(item.bytes);
  element('duration').textContent = secondsText(metadata.duration);
  element('resolution').textContent = metadata.video?.width && metadata.video?.height
    ? metadata.video.width + ' × ' + metadata.video.height : '—';
  element('video-codec').textContent = missing(metadata.video?.codec_name);
  element('audio-codec').textContent = metadata.audio ? missing(metadata.audio.codec_name) : '无音轨';
  const start = element('trim-start');
  const end = element('trim-end');
  start.max = end.max = String(metadata.duration);
  start.value = '0';
  end.value = String(metadata.duration);
  results.clear();
  for (const mode of Object.keys(modes)) delete element(mode).dataset.jobId;
  setPreview(null);
}

async function discardImport(id) {
  const route = '/api/uploads/' + id;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await remove(route);
      return;
    } catch (error) {
      if (error.status === 404) {
        await remove('/api/media/' + id).catch(() => {});
        return;
      }
      if (error.status !== 409) return;
      await pause(250);
    }
  }
}

element('pick').addEventListener('click', async () => {
  if (busy) return;
  const operation = { type: 'pick', controller: new AbortController() };
  busy = operation;
  render();
  report('请选择源视频');
  const { signal } = operation.controller;
  let upload;
  try {
    if (!globalThis.showOpenFilePicker) throw new Error('当前运行环境未提供系统文件选择器。');
    const [handle] = await globalThis.showOpenFilePicker();
    if (!handle) {
      report('已取消文件选择');
      return;
    }
    const file = await handle.getFile();
    operation.type = 'import';
    render();
    progress(0);
    report('正在导入视频');
    upload = await send('/api/uploads', { name: file.name, size: file.size }, signal);
    const route = '/api/uploads/' + upload.id;
    let offset = 0;
    while (offset < file.size) {
      signal.throwIfAborted();
      const next = Math.min(offset + upload.chunkSize, file.size);
      const body = new Uint8Array(await file.slice(offset, next).arrayBuffer());
      const receipt = await json(route + '/append?offset=' + offset, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body, signal
      });
      if (receipt.received !== next) throw new Error('导入数据不完整。请重新选择视频。');
      offset = next;
      progress(Math.min(99, Math.floor(offset / file.size * 100)));
    }
    report('正在读取视频信息');
    const imported = await json(route + '/complete', { method: 'POST', signal });
    signal.throwIfAborted();
    const previous = source;
    updateSource(imported);
    upload = undefined;
    if (previous) void remove('/api/media/' + previous.id).catch(() => {});
    progress(100);
    report('视频已导入');
  } catch (error) {
    if (upload) void discardImport(upload.id);
    if (operation.type === 'import') progress(0);
    if (signal.aborted) report('已取消导入');
    else if (error.name === 'AbortError' && operation.type === 'pick') report('已取消文件选择');
    else displayError(error);
  } finally {
    busy = null;
    render();
  }
});

element('cancel-import').addEventListener('click', () => {
  if (busy?.type !== 'import') return;
  busy.controller.abort();
  render();
});

async function readJob(path) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await json(path);
    } catch (error) {
      if (error.status && error.status < 500) throw error;
      lastError = error;
      await pause(300);
    }
  }
  throw lastError;
}

async function run(mode) {
  if (!source || busy) return;
  const params = { id: source.id, mode };
  if (mode === 'trim') {
    params.start = element('trim-start').valueAsNumber;
    params.end = element('trim-end').valueAsNumber;
    if (!Number.isFinite(params.start) || !Number.isFinite(params.end) ||
      params.start < 0 || params.end <= params.start || params.end > source.metadata.duration) {
      report('请输入有效的起止时间，结束时间不能超过视频时长。');
      element(params.start < 0 || !Number.isFinite(params.start) ? 'trim-start' : 'trim-end').focus();
      return;
    }
  }
  const operation = { type: 'job', id: null, cancelling: false };
  busy = operation;
  delete element(mode).dataset.jobId;
  render();
  progress(0);
  report(modes[mode].running);
  try {
    let job = await send('/api/jobs', params);
    operation.id = job.id;
    element(mode).dataset.jobId = job.id;
    render();
    const path = '/api/jobs/' + job.id;
    for (;;) {
      progress(job.percent, job.outTimeUs);
      if (job.state !== 'running' && job.state !== 'cancelling') break;
      await pause(150);
      job = await readJob(path);
    }
    if (job.state === 'cancelled') {
      report('任务已取消');
      return;
    }
    if (job.state !== 'complete') throw new Error(job.error || '媒体任务失败。');
    const previous = results.get(mode);
    results.set(mode, job.media);
    if (job.media.kind === 'webm') setPreview(job.media);
    if (previous) void remove(previous.url).catch(() => {});
    report(modes[mode].done);
  } catch (error) {
    if (operation.id) void remove('/api/jobs/' + operation.id).catch(() => {});
    displayError(error);
  } finally {
    busy = null;
    render();
  }
}

element('convert').addEventListener('click', () => void run('convert'));
element('trim-form').addEventListener('submit', event => {
  event.preventDefault();
  void run('trim');
});
element('audio').addEventListener('click', () => void run('audio'));
element('cancel-job').addEventListener('click', async () => {
  const operation = busy;
  if (operation?.type !== 'job' || !operation.id || operation.cancelling) return;
  operation.cancelling = true;
  report('正在取消任务');
  render();
  try {
    await remove('/api/jobs/' + operation.id);
  } catch (error) {
    if (busy !== operation) return;
    operation.cancelling = false;
    displayError(error);
    render();
  }
});

function clock(value) {
  const total = Math.max(0, Math.floor(Number.isFinite(value) ? value : 0));
  const chunks = [Math.floor(total / 60) % 60, total % 60];
  if (total >= 3600) chunks.unshift(Math.floor(total / 3600));
  return chunks.map(part => String(part).padStart(2, '0')).join(':');
}

function updateTime() {
  if (Number.isFinite(video.duration) && video.duration > 0) {
    seek.max = String(video.duration);
    seek.value = String(video.currentTime);
    seek.setAttribute('aria-valuetext', clock(video.currentTime) + ' / ' + clock(video.duration));
  }
  element('play-time').textContent = clock(video.currentTime) + ' / ' + clock(video.duration);
}

function updatePlayback() {
  const ready = Boolean(previewId && video.readyState >= 1 && !video.error);
  element('play-toggle').disabled = !ready;
  element('play-toggle').textContent = video.paused ? '播放' : '暂停';
  element('mute-toggle').disabled = !ready;
  element('mute-toggle').textContent = video.muted ? '取消静音' : '静音';
  seek.disabled = !ready || !Number.isFinite(video.duration);
}

function setPreview(item) {
  if (item?.id === previewId) return;
  previewId = item?.id ?? null;
  video.pause();
  element('preview-error').hidden = true;
  video.hidden = !item;
  element('preview-empty').hidden = Boolean(item);
  element('preview-name').textContent = item?.name || '暂无视频';
  element('preview-name').title = item?.name || '';
  seek.value = '0';
  if (item) video.src = item.url;
  else video.removeAttribute('src');
  video.load();
  updateTime();
  updatePlayback();
}

video.addEventListener('loadedmetadata', () => {
  updateTime();
  updatePlayback();
});
for (const name of ['timeupdate', 'durationchange', 'seeked']) video.addEventListener(name, updateTime);
for (const name of ['play', 'pause', 'ended', 'volumechange', 'emptied']) video.addEventListener(name, updatePlayback);
video.addEventListener('error', () => {
  if (!previewId || !video.error) return;
  const message = element('preview-error');
  message.textContent = '无法播放此预览。已生成的文件仍可保存。';
  message.hidden = false;
  updatePlayback();
});
element('play-toggle').addEventListener('click', async () => {
  const id = previewId;
  if (!video.paused) {
    video.pause();
    return;
  }
  try {
    await video.play();
  } catch (error) {
    if (id !== previewId || error.name === 'AbortError') return;
    const message = element('preview-error');
    message.textContent = '播放无法启动，请再次点击播放。';
    message.hidden = false;
  }
});
element('mute-toggle').addEventListener('click', () => { video.muted = !video.muted; });
seek.addEventListener('input', () => {
  if (Number.isFinite(video.duration)) video.currentTime = seek.valueAsNumber;
});
for (const mode of ['convert', 'trim']) {
  element('preview-' + mode).addEventListener('click', () => setPreview(results.get(mode)));
}

async function save(mode) {
  const output = results.get(mode);
  if (!output || busy) return;
  busy = { type: 'save' };
  render();
  report('请选择保存位置');
  let writer;
  let reader;
  try {
    if (!globalThis.showSaveFilePicker) throw new Error('当前运行环境未提供系统保存对话框。');
    const handle = await globalThis.showSaveFilePicker({ suggestedName: output.name });
    if (!handle) {
      report('已取消保存');
      return;
    }
    report('正在保存文件');
    const response = await call(output.url);
    if (!response.body) throw new Error('未收到导出文件。');
    reader = response.body.getReader();
    writer = await handle.createWritable();
    let bytes = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      await writer.write(value);
      bytes += value.byteLength;
    }
    if (bytes !== output.bytes) throw new Error('保存的数据不完整，请重试。');
    await writer.close();
    report('已保存：' + handle.name);
  } catch (error) {
    await reader?.cancel().catch(() => {});
    await writer?.abort().catch(() => {});
    if (error.name === 'AbortError') report('已取消保存');
    else displayError(error);
  } finally {
    reader?.releaseLock();
    busy = null;
    render();
  }
}

for (const mode of Object.keys(modes)) element('save-' + mode).addEventListener('click', () => void save(mode));
render();
