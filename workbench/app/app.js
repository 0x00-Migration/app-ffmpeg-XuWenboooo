const element = id => document.getElementById(id);
const modes = {
  convert: { running: '正在转码', done: '转码完成' },
  trim: { running: '正在剪辑', done: '剪辑完成' },
  audio: { running: '正在提取音频', done: '音频提取完成' },
  budget: { running: '正在按预算压缩', done: '预算压缩完成' },
  scene: { running: '正在检测场景', done: '场景检测完成' },
  loudness: { running: '正在分析和标准化响度', done: '响度标准化完成' }
};
const outputModes = ['convert', 'trim', 'audio', 'budget', 'loudness'];
const inputSettings = {
  budget: { input: 'budget-kib', key: 'limitKiB', valid: value => Number.isInteger(value) && value >= 16 && value <= 20971520,
    error: '请输入有效的大小上限（至少 16 KiB）。' },
  scene: { input: 'scene-threshold', key: 'threshold', valid: value => value >= 1 && value <= 100,
    error: '请输入 1 到 100 之间的场景灵敏度阈值。' },
  loudness: { input: 'loudness-target', key: 'targetLufs', valid: value => value >= -24 && value <= -12,
    error: '请输入 -24 到 -12 LUFS 之间的目标响度。' }
};
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const video = element('preview-video');
const seek = element('seek');
const results = new Map();
let source = null;
let busy = null;
let previewId = null;
let sceneData = null;
let loudnessData = null;
let batchRows = [];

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
  for (const id of ['trim', 'trim-start', 'trim-end', 'budget', 'budget-kib', 'scene', 'scene-threshold']) element(id).disabled = trimDisabled;
  element('loudness-target').disabled = element('loudness').disabled = element('audio').disabled;
  const cancelJob = element('cancel-job');
  cancelJob.hidden = busy?.type !== 'job';
  cancelJob.disabled = !busy?.id || busy?.cancelling;
  const cancelImport = element('cancel-import');
  cancelImport.hidden = busy?.type !== 'import';
  cancelImport.disabled = busy?.controller?.signal.aborted ?? false;

  element('results-empty').hidden = results.size > 0;
  for (const mode of outputModes) {
    const result = results.get(mode);
    element('output-' + mode).hidden = !result;
    element('save-' + mode).disabled = !result || Boolean(busy);
    if (!result) continue;
    const name = element('output-name-' + mode);
    name.textContent = result.name;
    name.title = result.name;
    const budgetText = result.result?.limitBytes ? ' · 上限 ' + sizeText(result.result.limitBytes) : '';
    element('output-meta-' + mode).textContent = secondsText(result.metadata.duration) + ' · ' + sizeText(result.bytes) + budgetText;
  }
  renderAdvanced();
}

function actionButton(label, listener) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'small';
  button.textContent = label;
  button.disabled = Boolean(busy);
  button.addEventListener('click', listener);
  return button;
}

function renderAdvanced() {
  element('batch-pick').disabled = Boolean(busy) || batchRows.length >= 32;
  element('batch-start').disabled = Boolean(busy) || !batchRows.some(row => row.input);
  element('batch-clear').disabled = Boolean(busy) || !batchRows.length;
  element('batch-cancel').hidden = busy?.type !== 'batch';
  element('batch-cancel').disabled = !busy?.id || Boolean(busy?.cancelling);
  const status = { ready: '待处理', queued: '排队中', running: '正在转码', cancelling: '正在取消',
    cancelled: '已取消', complete: '已完成', failed: '失败' };
  element('batch-results').replaceChildren(...batchRows.map(row => {
    const line = document.createElement('li');
    line.dataset.state = row.job?.state || (row.error ? 'failed' : 'ready');
    if (row.job) line.dataset.jobId = row.job.id;
    const info = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = row.name;
    name.title = row.name;
    const note = document.createElement('span');
    note.textContent = row.error || row.job?.error || status[line.dataset.state] +
      (row.job?.state === 'running' ? ' · ' + row.job.percent + '%' : '') +
      (row.job?.media ? ' · ' + sizeText(row.job.media.bytes) : '');
    info.append(name, note);
    line.append(info);
    if (row.job?.media) {
      const save = actionButton('保存 WebM', () => void saveArtifact(row.job.media));
      save.dataset.batchSave = row.job.id;
      save.setAttribute('aria-label', '保存 WebM ' + row.name);
      line.append(save);
    }
    return line;
  }));
  const summary = element('scene-summary');
  summary.hidden = !sceneData;
  summary.textContent = sceneData
    ? sceneData.cuts.length ? '检测到 ' + sceneData.cuts.length + ' 个切换' : '未检测到切换，可导出完整片段'
    : '';
  element('scene-results').replaceChildren(...(sceneData?.scenes ?? []).map((scene, index) => {
    const line = document.createElement('li');
    line.dataset.start = String(scene.start);
    line.dataset.end = String(scene.end);
    const span = document.createElement('div');
    span.textContent = secondsText(scene.start) + ' – ' + secondsText(scene.end);
    const button = actionButton('生成第 ' + (index + 1) + ' 段', () => {
      element('trim-start').value = String(scene.start);
      element('trim-end').value = String(scene.end);
      void run('trim');
    });
    button.dataset.sceneIndex = String(index);
    button.setAttribute('aria-label', '生成第 ' + (index + 1) + ' 段，' + secondsText(scene.start) + '至' + secondsText(scene.end));
    line.append(span, button);
    return line;
  }));
  const loudnessResult = element('loudness-result');
  loudnessResult.hidden = !loudnessData;
  loudnessResult.textContent = loudnessData
    ? '原音轨 ' + loudnessData.input.integrated.toFixed(2) + ' LUFS · 目标 ' + loudnessData.targetLufs +
      ' LUFS · 输出 ' + loudnessData.output.integrated.toFixed(2) + ' LUFS · 真峰值 ' + loudnessData.output.peak.toFixed(2) + ' dBTP'
    : '';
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
  sceneData = null;
  loudnessData = null;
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

async function uploadFile(file, signal, notify) {
  const upload = await send('/api/uploads', { name: file.name, size: file.size }, signal);
  const route = '/api/uploads/' + upload.id;
  try {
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
      notify(Math.min(99, offset / file.size * 100));
    }
    notify(99, true);
    const imported = await json(route + '/complete', { method: 'POST', signal });
    signal.throwIfAborted();
    return imported;
  } catch (error) {
    void discardImport(upload.id);
    throw error;
  }
}

async function pickVideos(multiple) {
  if (busy) return;
  const operation = { type: 'pick', controller: new AbortController() };
  busy = operation;
  render();
  report('请选择源视频');
  const { signal } = operation.controller;
  try {
    if (!globalThis.showOpenFilePicker) throw new Error('当前运行环境未提供系统文件选择器。');
    const handles = multiple ? await globalThis.showOpenFilePicker({ multiple: true }) : await globalThis.showOpenFilePicker();
    if (!handles.length) {
      report('已取消文件选择');
      return;
    }
    if (multiple && batchRows.length + handles.length > 32) throw new Error('每批最多添加 32 个视频。');
    operation.type = 'import';
    render();
    progress(0);
    report('正在导入视频');
    if (multiple) {
      for (let index = 0; index < handles.length; index += 1) {
        const handle = handles[index];
        const row = { name: handle.name };
        try {
          row.input = await uploadFile(await handle.getFile(), signal, value =>
            progress(Math.floor((index * 100 + value) / handles.length)));
        } catch (error) {
          if (signal.aborted) throw error;
          row.error = String(error.message).split('\n')[0];
        }
        batchRows.push(row);
        render();
      }
      progress(100);
      report('批量选取完成');
      return;
    }
    const imported = await uploadFile(await handles[0].getFile(), signal, (value, inspect) => {
      progress(Math.floor(value));
      if (inspect) report('正在读取视频信息');
    });
    const previous = source;
    updateSource(imported);
    if (previous) void remove('/api/media/' + previous.id).catch(() => {});
    progress(100);
    report('视频已导入');
  } catch (error) {
    if (operation.type === 'import') progress(0);
    if (signal.aborted) report('已取消导入');
    else if (error.name === 'AbortError' && operation.type === 'pick') report('已取消文件选择');
    else displayError(error);
  } finally {
    busy = null;
    render();
  }
}
element('pick').addEventListener('click', () => void pickVideos(false));
element('batch-pick').addEventListener('click', () => void pickVideos(true));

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
  const setting = inputSettings[mode];
  if (setting) {
    const field = element(setting.input);
    if (!setting.valid(field.valueAsNumber)) {
      report(setting.error);
      field.focus();
      return;
    }
    params[setting.key] = field.valueAsNumber;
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
    if (mode === 'scene') sceneData = job.result;
    else {
      const previous = results.get(mode);
      results.set(mode, { ...job.media, result: job.result });
      if (job.media.kind === 'webm') setPreview(job.media);
      if (previous) void remove(previous.url).catch(() => {});
    }
    if (mode === 'loudness') loudnessData = job.result;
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
for (const mode of Object.keys(inputSettings)) element(mode).addEventListener('click', () => void run(mode));

async function runBatch() {
  const rows = batchRows.filter(row => row.input);
  if (busy || !rows.length) return;
  const operation = { type: 'batch', id: null, cancelling: false };
  busy = operation;
  delete element('batch-start').dataset.batchId;
  render();
  progress(0);
  report('正在批量转码');
  try {
    let batch = await send('/api/batches', { ids: rows.map(row => row.input.id) });
    operation.id = batch.id;
    element('batch-start').dataset.batchId = batch.id;
    for (const row of rows) if (row.job?.media) void remove(row.job.media.url).catch(() => {});
    for (;;) {
      const tasks = new Map(batch.tasks.map(job => [job.sourceId, job]));
      for (const row of rows) row.job = tasks.get(row.input.id);
      progress(batch.percent);
      render();
      if (batch.state !== 'running' && batch.state !== 'cancelling') break;
      await pause(150);
      batch = await readJob('/api/batches/' + batch.id);
    }
    if (batch.state === 'cancelled') report('批量任务已取消');
    else if (batch.tasks.some(job => job.state === 'complete')) report('批量转码完成');
    else report('批量转码失败');
  } catch (error) {
    if (operation.id) void remove('/api/batches/' + operation.id).catch(() => {});
    displayError(error);
  } finally {
    busy = null;
    render();
  }
}

element('batch-start').addEventListener('click', () => void runBatch());
element('batch-clear').addEventListener('click', () => {
  if (busy) return;
  for (const row of batchRows) if (row.input) void remove('/api/media/' + row.input.id).catch(() => {});
  batchRows = [];
  delete element('batch-start').dataset.batchId;
  render();
});

async function cancelOperation(type) {
  const operation = busy;
  if (operation?.type !== type || !operation.id || operation.cancelling) return;
  operation.cancelling = true;
  report('正在取消任务');
  render();
  try {
    await remove((type === 'batch' ? '/api/batches/' : '/api/jobs/') + operation.id);
  } catch (error) {
    if (busy !== operation) return;
    operation.cancelling = false;
    displayError(error);
    render();
  }
}
element('cancel-job').addEventListener('click', () => void cancelOperation('job'));
element('batch-cancel').addEventListener('click', () => void cancelOperation('batch'));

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
for (const mode of ['convert', 'trim', 'budget']) {
  element('preview-' + mode).addEventListener('click', () => setPreview(results.get(mode)));
}

async function saveArtifact(output) {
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

for (const mode of outputModes) element('save-' + mode).addEventListener('click', () => void saveArtifact(results.get(mode)));
render();
