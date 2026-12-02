"""Exercise the installed app in a logged-in Dopame desktop through acdev."""

import argparse
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
import re
import shlex
import subprocess
import time

from native_dialog import choose_in_portal


APP_ID = 'ffmpeg-workbench'
APP_NAME = 'FFmpeg 媒体工作台'
TRIM_START = 5.3
TRIM_END = 9.1
CHECKS = {
    'F01': 'Native file picker and imported MP4 metadata',
    'F02': 'Native FFmpeg transcoding progress and real video playback',
    'F03': 'Time-range trim and native save of the selected interval',
    'F04': 'Audio extraction and native save of an MP3',
}
PLAYBACK = r'''(() => {
  const video = document.querySelector('#preview-video');
  if (!video) return null;
  const rect = video.getBoundingClientRect();
  const frame = document.createElement('canvas');
  frame.width = 160; frame.height = 90;
  let frameHash = null, frameError = null;
  if (video.readyState >= 2 && video.videoWidth) {
    try {
      const context = frame.getContext('2d');
      context.drawImage(video, 0, 0, frame.width, frame.height);
      let hash = 2166136261;
      for (const byte of context.getImageData(0, 0, frame.width, frame.height).data) {
        hash = Math.imul(hash ^ byte, 16777619);
      }
      frameHash = (hash >>> 0).toString(16).padStart(8, '0');
    } catch (error) { frameError = String(error); }
  }
  return {wallMs: Date.now(), currentTime: video.currentTime,
    paused: video.paused, seeking: video.seeking, readyState: video.readyState,
    width: video.videoWidth, height: video.videoHeight, duration: video.duration,
    viewport: {x: rect.x, y: rect.y, width: rect.width, height: rect.height},
    source: video.currentSrc, decodedFrames: video.getVideoPlaybackQuality?.().totalVideoFrames ?? null,
    mediaError: video.error?.message ?? null, frameHash, frameError};
})()'''
PROGRESS = r'''(() => {
  const progress = document.querySelector('#progress');
  const state = document.querySelector('#state');
  const rows = [];
  const sample = () => {
    const row = {wallMs: Date.now(), elapsedMs: performance.now(), value: progress.value,
      outTimeUs: progress.dataset.outTimeUs ?? null, state: state.textContent.trim()};
    const last = rows.at(-1);
    if (!last || last.state !== row.state || last.value !== row.value || last.outTimeUs !== row.outTimeUs) rows.push(row);
  };
  globalThis.ffValidationProgress?.observer.disconnect();
  const observer = new MutationObserver(sample);
  observer.observe(progress, {attributes: true});
  observer.observe(state, {subtree: true, childList: true, characterData: true});
  globalThis.ffValidationProgress = {rows, observer};
  sample();
  return true;
})()'''


def timestamp():
    return datetime.now(timezone.utc).isoformat()


def dump(path, payload):
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def require(condition, reason):
    if not condition:
        raise AssertionError(reason)


def wait_for(function, description, seconds=15):
    deadline = time.monotonic() + seconds
    error = None
    while time.monotonic() < deadline:
        try:
            result = function()
            if result:
                return result
        except (LookupError, RuntimeError, json.JSONDecodeError) as exception:
            error = exception
        time.sleep(.25)
    raise RuntimeError(f'Timed out waiting for {description}. Last error: {error}')


class Desktop:
    def __init__(self, folder):
        self.folder = folder
        self.log = folder / 'desktop-ui.log'
        self.window = None
        self.web = None

    def command(self, *args, session=True, source=None, limit=25, strict=True):
        command = ['acdev', *args]
        if session:
            command.extend(('--session', 'vm'))
        with self.log.open('a', encoding='utf-8') as log:
            log.write(f'\n{timestamp()} $ {shlex.join(command)}\n')
            if source is not None:
                log.write(source + '\n')
        try:
            output = subprocess.run(command, input=source, text=True, encoding='utf-8',
                                    capture_output=True, timeout=limit)
        except subprocess.TimeoutExpired as error:
            raise RuntimeError(f'{command[1]} exceeded {limit}s') from error
        with self.log.open('a', encoding='utf-8') as log:
            log.write(f'{timestamp()} exit={output.returncode}\n{output.stdout}{output.stderr}')
        if strict and output.returncode:
            raise RuntimeError(f'{command[1]} exit {output.returncode}: {(output.stderr or output.stdout).strip()[:800]}')
        return output.stdout

    def guest(self, *args, limit=25, strict=True):
        return self.command('vm', 'run', '--', shlex.join(args), session=False, limit=limit, strict=strict)

    def evaluate(self, expression):
        return json.loads(self.command('eval', self.web, '-', source=expression))

    def element(self, window, role, name):
        screen = self.command('inspect', '--window', window)
        match = re.search(rf'^\s+- {role} "{re.escape(name)}".*\[({window}\.\d+)\]', screen, re.MULTILINE)
        if not match:
            raise LookupError(f'{role} {name} is absent from {window}')
        return match.group(1)

    def target(self, selector):
        refs = self.command('query', selector, '--window', self.window)
        match = re.search(r'\[(w\d+\.\d+)\]', refs)
        if not match:
            raise LookupError(f'{selector} has no accessible ref in {self.window}: {refs}')
        return match.group(1)

    def click(self, selector):
        return self.command('act', self.target(selector), 'click')

    def type_value(self, selector, value):
        ref = self.target(selector)
        self.command('act', ref, 'click')
        self.command('act', ref, 'key', 'ctrl+a')
        return self.command('act', ref, 'type', str(value))

    def screenshot(self, label):
        path = self.folder / f'{label}.png'
        self.command('vm', 'screenshot', str(path), session=False)
        return path.name

    def visible_frame(self, label, measurement):
        screenshot = self.screenshot(label)
        rect = measurement['viewport']
        # A centered crop stays inside the video surface below the filled
        # window's native chrome. It excludes controls, Dock and text labels.
        width = round(rect['width'] * .32)
        height = round(rect['height'] * .25)
        x = round(rect['x'] + rect['width'] * .34)
        y = round(rect['y'] + rect['height'] * .42 + 60)
        crop = f'crop={width}:{height}:{x}:{y},format=rgb24'
        pixels = subprocess.check_output(['ffmpeg', '-v', 'error', '-nostdin', '-threads', '1', '-filter_threads', '1',
                                          '-i', str(self.folder / screenshot), '-vf', crop, '-threads', '1', '-f', 'rawvideo', '-'])
        require(len(pixels) == width * height * 3, f'Unexpected video screenshot crop length for {screenshot}')
        return {'screenshot': screenshot, 'sha256': sha256(pixels).hexdigest(),
                'crop': {'x': x, 'y': y, 'width': width, 'height': height}}

    def open(self):
        existing = self.find_window()
        if existing:
            self.command('act', existing, 'close', strict=False)
            wait_for(lambda: not self.find_window(), 'previous app window closing')
        home = self.command('inspect', '--window', 'w0')
        if 'dialog "应用"' not in home:
            self.command('act', self.element('w0', 'button', '应用'), 'click')
        search = wait_for(lambda: self.element('w0', 'textbox', '搜索'), 'desktop application search')
        self.command('act', search, 'settext', 'FFmpeg')
        item = wait_for(lambda: self.element('w0', 'listitem', APP_NAME), 'installed app in desktop Applications')
        self.command('act', item, 'click')

        self.window = wait_for(self.find_window, 'installed app window', 30)
        self.command('act', self.window, 'focus')
        self.command('act', self.window, 'fill', strict=False)
        self.web = wait_for(self.find_web, 'installed app web')
        wait_for(lambda: self.evaluate('Boolean(document.querySelector("#pick"))'), 'file picker button')

    def find_window(self):
        match = re.search(rf'^- window .*\[app={APP_ID}\].*\[(w\d+)\]$',
                          self.command('inspect', '--all'), re.MULTILINE)
        return match.group(1) if match else None

    def find_web(self):
        for row in self.command('webs').splitlines():
            fields = row.split()
            if len(fields) >= 4 and fields[2] == APP_ID and fields[3] == self.window[1:]:
                return fields[0]
        return None

    def state(self):
        return self.evaluate('document.querySelector("#state").textContent.trim()')

    def await_state(self, phrase, seconds=20):
        return self.await_matching_state(lambda state: phrase in state, f'UI status {phrase}', seconds)

    def await_matching_state(self, predicate, description, seconds=20):
        def matched_state():
            state = self.state()
            return state if predicate(state) else None
        return wait_for(matched_state, description, seconds)

    def choose(self, selector, kind, path=None, *, screenshot):
        self.click(selector)

        def visible_portal():
            screen = self.command('inspect', '--all')
            return next((line for line in screen.splitlines() if '[app=xdg-desktop-portal-gtk]' in line
                         and '[native]' in line and '[focused]' in line), None)

        window = wait_for(visible_portal, f'focused native {kind} portal')
        picture = self.screenshot(screenshot)
        with self.log.open('a', encoding='utf-8') as log:
            log.write(f'\n{timestamp()} QEMU console keys to focused GTK {kind} portal: {path or "Esc"}\n')
        choose_in_portal(kind, path)
        wait_for(lambda: not visible_portal(), f'native {kind} portal closing', 12)
        return {'window': window, 'screenshot': picture}

    def job(self, selector):
        return self.evaluate(f'''(async () => {{
          const id = document.querySelector({json.dumps(selector)}).dataset.jobId;
          if (!id) return null;
          const response = await fetch('/api/jobs/' + encodeURIComponent(id));
          return {{id, httpStatus: response.status, data: await response.json()}};
        }})()''')

    def save(self, selector, target):
        portal = self.choose(selector, 'save', target, screenshot='portal-save-' + Path(target).stem)
        state = self.await_state(f'已保存：{Path(target).name}', 28)
        receipt = self.guest('runuser', '-u', 'dopame', '--', 'sha256sum', target)
        require(re.match(r'^[a-f0-9]{64}\s', receipt), f'Missing save digest for {target}')
        self.command('vm', 'pull', target, str(self.folder / Path(target).name), session=False, limit=120)
        return {'guestPath': target, 'state': state, 'guestSha256': receipt.split()[0], 'portal': portal}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('evidence', type=Path)
    parser.add_argument('run_id')
    parser.add_argument('--fixture-name', default='Moving timeline 01.mp4')
    parser.add_argument('--continue-after-conversion', type=Path,
                        help='resume the same live installed window using a saved attempt JSON')
    args = parser.parse_args()
    evidence = args.evidence.resolve()
    install = (evidence / 'install.log').read_text(encoding='utf-8')
    archive_hash = re.search(r'^archiveSha256=([a-f0-9]{64})$', install, re.MULTILINE).group(1)
    guest = f'/home/dopame/ffmpeg-validation/{args.run_id}'
    desktop = Desktop(evidence)
    results = {
        'runId': args.run_id,
        'startedAt': timestamp(),
        'archiveSha256': archive_hash,
        'mode': 'installed archive in official logged-in Dopame desktop; native GTK portals driven by QEMU console keys',
        'checks': [{'id': check, 'name': name, 'status': 'NOT_RUN'} for check, name in CHECKS.items()],
    }
    output = evidence / 'desktop-ui.json'
    active = None

    def begin(check):
        nonlocal active
        active = next(row for row in results['checks'] if row['id'] == check)
        active.update(status='RUNNING', observation={})
        return active['observation']

    def done():
        active['status'] = 'PASS'
        dump(output, results)

    def import_and_convert():
        import_result = begin('F01')
        desktop.open()
        import_result['window'] = desktop.window
        import_result['web'] = desktop.web
        import_result['health'] = desktop.evaluate("fetch('/api/health').then(response => response.json())")
        import_result['cleanDesktop'] = desktop.screenshot('01-clean-installed-app')
        access = desktop.command('inspect', '--window', desktop.window, '--offscreen')
        (evidence / 'accessibility.txt').write_text(access, encoding='utf-8')
        import_result['cancelPortal'] = desktop.choose('#pick', 'open', screenshot='portal-open-cancel')
        import_result['cancelled'] = desktop.await_state('已取消文件选择')
        import_result['openPortal'] = desktop.choose('#pick', 'open', f'{guest}/{args.fixture_name}',
                                                     screenshot='portal-open-accept')
        import_result['state'] = desktop.await_state('视频已导入', 45)
        metadata = desktop.evaluate('''Object.fromEntries(['filename','duration','resolution','video-codec']
          .map(key => [key, document.getElementById(key).textContent.trim()]))''')
        require(metadata['filename'] == args.fixture_name, f'Selected basename differs: {metadata}')
        require('1280' in metadata['resolution'] and '720' in metadata['resolution'], f'Wrong dimensions: {metadata}')
        require('h264' in metadata['video-codec'].lower().replace('.', '').replace(' ', ''), f'Wrong codec: {metadata}')
        require('36' in metadata['duration'], f'Wrong duration display: {metadata}')
        import_result.update(metadata=metadata, screenshot=desktop.screenshot('02-mp4-imported'))
        done()

        convert = begin('F02')
        desktop.click('#convert')
        convert['cancelledJobBefore'] = wait_for(lambda: desktop.job('#convert'), 'started negative transcode')
        desktop.click('#cancel-job')
        convert['cancelled'] = desktop.await_state('任务已取消')
        convert['cancelledJobAfter'] = desktop.job('#convert')
        require(convert['cancelledJobAfter']['data']['state'] == 'cancelled', 'Backend did not acknowledge cancellation')
        desktop.evaluate(PROGRESS)
        desktop.click('#convert')
        convert['state'] = desktop.await_state('转码完成', 210)
        convert['progress'] = desktop.evaluate('globalThis.ffValidationProgress.rows')
        convert['job'] = desktop.job('#convert')
        return convert

    try:
        if args.continue_after_conversion:
            prior_file = args.continue_after_conversion.resolve()
            raw_prior = prior_file.read_bytes()
            prior = json.loads(raw_prior)
            require(prior['archiveSha256'] == archive_hash and prior['runId'] == args.run_id,
                    'Prior case data belongs to another package or run')
            require(prior['checks'][0]['status'] == 'PASS', 'Prior native source import did not pass')
            results['checks'][0] = prior['checks'][0]
            results['continuation'] = {'sourceTrace': str(prior_file), 'sourceTraceSha256': sha256(raw_prior).hexdigest(),
                                       'sourceStartedAt': prior['startedAt']}
            desktop.window = wait_for(desktop.find_window, 'same installed app window')
            require(desktop.window == prior['checks'][0]['observation']['window'], 'The prior app window is no longer open')
            desktop.web = wait_for(desktop.find_web, 'same installed app web')
            convert = begin('F02')
            convert.update(prior['checks'][1]['observation'])
            actual = desktop.job('#convert')
            require(actual['id'] == convert['job']['id'] and actual['data']['state'] == 'complete',
                    'The previously observed completed job is no longer active in this window')
            desktop.click('#seek')
            desktop.command('act', desktop.target('#seek'), 'key', 'home')
        else:
            convert = import_and_convert()
        progress = [row for row in convert['progress'] if row['state'] == '正在转码' and 0 < row['value'] < 100]
        distinct = {row['value'] for row in progress}
        require(convert['progress'][-1]['value'] == 100, 'Progress did not finish at 100')
        require(len(distinct) >= 2 and max(row['elapsedMs'] for row in progress) - min(row['elapsedMs'] for row in progress) >= 200,
                f'App never displayed at least two intermediate progress values over time: {convert["progress"]}')
        times = [int(row['outTimeUs']) for row in progress]
        require(times == sorted(times) and len(set(times)) >= 2 and times[-1] > times[0],
                f'FFmpeg out_time_us was missing or did not advance: {times}')
        desktop.evaluate('document.querySelector("#preview-video").scrollIntoView({block: "start"}); true')
        wait_for(lambda: (sample := desktop.evaluate(PLAYBACK)) and sample['readyState'] >= 2 and sample,
                 'decoded WebM frame', 35)
        initial = desktop.evaluate(PLAYBACK)
        if initial['paused']:
            desktop.click('#play-toggle')
        first = wait_for(lambda: (sample := desktop.evaluate(PLAYBACK)) and not sample['paused'] and sample,
                         'WebM playing')
        first['compositorFrame'] = desktop.visible_frame('03-playing-first-compositor-frame', first)
        second = wait_for(lambda: (sample := desktop.evaluate(PLAYBACK)) and sample['currentTime'] > first['currentTime'] + .7 and sample,
                          'WebM advancing by 0.7 seconds')
        second['compositorFrame'] = desktop.visible_frame('03-playing-next-compositor-frame', second)
        require(first['compositorFrame']['sha256'] != second['compositorFrame']['sha256'],
                f'Video pixels in the QEMU compositor did not change: {first}, {second}')
        require(first['width'] == second['width'] == 1280 and first['height'] == second['height'] == 720,
                f'Decoded frames have wrong size: {first}, {second}')
        if first['decodedFrames'] is not None and second['decodedFrames'] is not None:
            require(second['decodedFrames'] > first['decodedFrames'], 'Renderer video frame count did not advance')
        # A headless console screenshot can take longer than the remaining clip.
        # Put the video back into a measured playing state before exercising pause.
        before_pause = desktop.evaluate(PLAYBACK)
        if before_pause['paused'] or before_pause['duration'] - before_pause['currentTime'] < 8:
            desktop.click('#seek')
            desktop.command('act', desktop.target('#seek'), 'key', 'home')
            if desktop.evaluate(PLAYBACK)['paused']:
                desktop.click('#play-toggle')
            before_pause = wait_for(lambda: (sample := desktop.evaluate(PLAYBACK)) and not sample['paused']
                                    and sample['currentTime'] > .1 and sample, 'playing before pause')
        require(not before_pause['paused'], 'Pause test needs active playback')
        convert['beforePause'] = before_pause
        desktop.click('#play-toggle')
        paused = wait_for(lambda: (sample := desktop.evaluate(PLAYBACK)) and sample['paused'] and sample, 'paused preview')
        paused['compositorFrame'] = desktop.visible_frame('03-paused-compositor-frame', paused)
        time.sleep(.85)
        stable = desktop.evaluate(PLAYBACK)
        stable['compositorFrame'] = desktop.visible_frame('03-paused-later-compositor-frame', stable)
        require(abs(stable['currentTime'] - paused['currentTime']) < .08
                and stable['compositorFrame']['sha256'] == paused['compositorFrame']['sha256'],
                f'Paused playback continued: {paused}, {stable}')
        midpoint = stable['duration'] / 2
        target = 0 if abs(stable['currentTime'] - midpoint) < 4 else midpoint
        desktop.click('#seek')
        if target == 0:
            desktop.command('act', desktop.target('#seek'), 'key', 'home')
        seeked = wait_for(lambda: (sample := desktop.evaluate(PLAYBACK)) and not sample['seeking']
                          and abs(sample['currentTime'] - target) < 1
                          and abs(sample['currentTime'] - stable['currentTime']) >= 3 and sample,
                          f'actual seek from {stable["currentTime"]:.3f} to about {target:.3f} seconds')
        seeked['compositorFrame'] = desktop.visible_frame('03-webm-paused-after-seek', seeked)
        require(seeked['paused'] and seeked['compositorFrame']['sha256'] != stable['compositorFrame']['sha256'],
                f'Seek did not render a new paused frame: {stable}, {seeked}')
        convert['playback'] = dict(first=first, next=second, paused=paused, stable=stable,
                                   requestedSeekSeconds=target, seeked=seeked)
        desktop.click('#play-toggle')
        resumed = wait_for(lambda: (sample := desktop.evaluate(PLAYBACK)) and not sample['paused']
                           and sample['currentTime'] > seeked['currentTime'] + .6 and sample, 'resumed playback')
        resumed['compositorFrame'] = desktop.visible_frame('03-resumed-compositor-frame', resumed)
        require(resumed['compositorFrame']['sha256'] != seeked['compositorFrame']['sha256'], 'Resumed video pixels did not change')
        convert['playback']['resumed'] = resumed
        desktop.click('#play-toggle')
        convert['export'] = desktop.save('#save-convert', f'{guest}/exports/converted.webm')
        done()

        trim = begin('F03')
        desktop.type_value('#trim-start', 9.1)
        desktop.type_value('#trim-end', 5.3)
        desktop.click('#trim')
        rejected = desktop.await_state('请输入有效的起止时间')
        trim['rejectedRange'] = {'start': 9.1, 'end': 5.3, 'state': rejected, 'job': desktop.job('#trim')}
        require(trim['rejectedRange']['job'] is None, 'Inverted trim range unexpectedly created an FFmpeg task')
        desktop.type_value('#trim-start', TRIM_START)
        desktop.type_value('#trim-end', TRIM_END)
        observed_range = desktop.evaluate('''['#trim-start', '#trim-end'].map(selector => document.querySelector(selector).valueAsNumber)''')
        require(observed_range == [TRIM_START, TRIM_END], f'Unexpected control values: {observed_range}')
        desktop.click('#trim')
        trim['state'] = desktop.await_state('剪辑完成', 65)
        trim['range'] = observed_range
        trim['job'] = desktop.job('#trim')
        trim['export'] = desktop.save('#save-trim', f'{guest}/exports/clip.webm')
        trim['screenshot'] = desktop.screenshot('04-clip-saved')
        done()

        audio = begin('F04')
        desktop.click('#audio')
        audio['state'] = desktop.await_state('音频提取完成', 60)
        audio['job'] = desktop.job('#audio')
        audio['cancelPortal'] = desktop.choose('#save-audio', 'save', screenshot='portal-save-cancel')
        audio['cancelledSave'] = desktop.await_state('已取消保存')
        audio['export'] = desktop.save('#save-audio', f'{guest}/exports/extracted.mp3')
        audio['screenshot'] = desktop.screenshot('05-native-mp3-saved')
        done()

        active = None
        old_window = desktop.window
        results['restart'] = {'status': 'RUNNING', 'previousWindow': old_window}
        desktop.open()
        startup = desktop.state()
        exports = desktop.guest('runuser', '-u', 'dopame', '--', 'sha256sum',
                                f'{guest}/exports/converted.webm', f'{guest}/exports/clip.webm', f'{guest}/exports/extracted.mp3')
        expected = [entry['export']['guestSha256'] for entry in (convert, trim, audio)]
        require(desktop.window != old_window and startup == '请选择视频', f'Unexpected restarted app state: {startup}')
        require([line.split()[0] for line in exports.splitlines()] == expected, 'An external export changed after restarting')
        results['restart'].update(status='PASS', nextWindow=desktop.window, startup=startup,
                                  externalFiles=exports.splitlines(), screenshot=desktop.screenshot('06-reopened-app'))
    except Exception as error:
        if active is not None:
            active.update(status='FAIL', error=str(error))
            try:
                active['failureScreenshot'] = desktop.screenshot(active['id'].lower() + '-failure')
                desktop.command('inspect', '--all', strict=False)
            except Exception as capture_error:
                active['failureCaptureError'] = str(capture_error)
        elif 'restart' in results:
            results['restart'].update(status='FAIL', error=str(error))
        raise
    finally:
        results['finishedAt'] = timestamp()
        dump(output, results)


if __name__ == '__main__':
    main()
