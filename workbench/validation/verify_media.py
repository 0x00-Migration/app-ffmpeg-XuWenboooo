"""Reopen media saved by the installed desktop using host FFmpeg and FFprobe."""

import argparse
from array import array
from datetime import datetime, timezone
from hashlib import sha256
import json
from math import cos, pi, sqrt
from pathlib import Path
import subprocess
import sys


WIDTH = 160
HEIGHT = 90
FRAME_BYTES = WIDTH * HEIGHT
FRAME_RATE = 30
SAMPLE_RATE = 16000


def ffprobe(path):
    command = ['ffprobe', '-v', 'error', '-show_entries',
               'format=format_name,duration,size:stream=codec_name,codec_type,width,height,r_frame_rate,sample_rate',
               '-of', 'json', str(path)]
    return json.loads(subprocess.check_output(command))


def frames(path, count):
    command = ['ffmpeg', '-v', 'error', '-nostdin', '-threads', '2', '-filter_threads', '1', '-i', str(path),
               '-map', '0:v:0', '-an', '-frames:v', str(count), '-vf',
               f'scale={WIDTH}:{HEIGHT}:flags=area,format=gray', '-fps_mode', 'passthrough',
               '-threads', '1', '-f', 'rawvideo', '-']
    data = subprocess.check_output(command)
    if len(data) != count * FRAME_BYTES:
        raise ValueError(f'Wanted {count} video frames, retrieved {len(data) / FRAME_BYTES} from {path}')
    return [data[index:index + FRAME_BYTES] for index in range(0, len(data), FRAME_BYTES)]


def audio(path):
    command = ['ffmpeg', '-v', 'error', '-nostdin', '-ss', '2', '-i', str(path), '-t', '2',
               '-map', '0:a:0', '-vn', '-ac', '1', '-ar', str(SAMPLE_RATE), '-f', 's16le', '-']
    pcm = array('h', subprocess.check_output(command))
    if sys.byteorder != 'little':
        pcm.byteswap()
    if len(pcm) != 2 * SAMPLE_RATE:
        raise ValueError(f'Wrong PCM sample count {len(pcm)} from {path}')
    upward = sum(previous <= 0 and current > 0 for previous, current in zip(pcm, pcm[1:]))
    energy = sum(sample ** 2 for sample in pcm)

    def tone_power(frequency):
        coefficient = 2 * cos(2 * pi * frequency / SAMPLE_RATE)
        previous = earlier = 0.0
        for sample in pcm:
            previous, earlier = sample + coefficient * previous - earlier, previous
        return previous ** 2 + earlier ** 2 - coefficient * previous * earlier

    # Compare spectral energy near the fixture's published 768 Hz calibration.
    # Codec quantization and discontinuities can shift naïve zero-crossing counts.
    power, tone = max((tone_power(hz), hz) for hz in range(730, 807))
    return {'sampleRate': SAMPLE_RATE, 'decodedSamples': len(pcm),
            'rms': sqrt(energy / len(pcm)), 'toneHz': tone,
            'toneEnergyFraction': 2 * power / (len(pcm) * energy) if energy else 0.0,
            'zeroCrossingHz': upward * SAMPLE_RATE / (len(pcm) - 1),
            'pcmSha256': sha256(pcm.tobytes()).hexdigest()}


def describe(path):
    with path.open('rb') as file:
        digest = sha256()
        for chunk in iter(lambda: file.read(1024 * 1024), b''):
            digest.update(chunk)
    return {'file': path.name, 'sha256': digest.hexdigest(), 'probe': ffprobe(path)}


def streams(file):
    return {stream['codec_type']: stream for stream in file['probe']['streams']}


def duration(file):
    return float(file['probe']['format']['duration'])


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def distance(first, second):
    return round(sum(abs(x - y) for x, y in zip(first, second)) / FRAME_BYTES, 5)


def validate_clip(source, clip, start, end):
    expected_frames = round((end - start) * FRAME_RATE)
    input_frames = frames(source, round((end + 1.1) * FRAME_RATE))
    output_frames = frames(clip, expected_frames)
    pairs = []
    for index in (0, 9, 45, 96, expected_frames - 1):
        expected = round(start * FRAME_RATE) + index
        output = output_frames[index]
        # Search over a full second in both directions, plus unrelated points.
        candidates = set(range(expected - FRAME_RATE, expected + FRAME_RATE + 1)) | {0, 60}
        scores = sorted((distance(output, input_frames[candidate]), candidate) for candidate in candidates)
        mean_error, match = scores[0]
        pairs.append({'clipFrame': index, 'clipRelativeSeconds': index / FRAME_RATE,
                      'expectedSourceFrame': expected, 'matchedSourceFrame': match,
                      'expectedSourceSeconds': expected / FRAME_RATE,
                      'matchedSourceSeconds': match / FRAME_RATE,
                      'meanLumaError': mean_error, 'clipFrameSha256': sha256(output).hexdigest(),
                      'sourceFrameSha256': sha256(input_frames[match]).hexdigest(),
                      'wrongStartFrameError': distance(output, input_frames[0])})
    return pairs


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('run', type=Path)
    parser.add_argument('fixture', type=Path)
    args = parser.parse_args()
    folder = args.run.resolve()
    ui = json.loads((folder / 'desktop-ui.json').read_text(encoding='utf-8'))
    captures = {case['id']: case for case in ui['checks']}
    results = {
        'runId': ui['runId'], 'archiveSha256': ui['archiveSha256'],
        'verification': 'independent FFprobe and FFmpeg processes on Ubuntu host',
        'ffprobe': subprocess.check_output(['ffprobe', '-version'], text=True).splitlines()[0],
        'ffmpeg': subprocess.check_output(['ffmpeg', '-version'], text=True).splitlines()[0],
        'source': describe(args.fixture), 'checks': [],
    }
    failed = False
    for identifier, filename in (('F02', 'converted.webm'), ('F03', 'clip.webm'), ('F04', 'extracted.mp3')):
        result = {'id': identifier, 'status': 'FAIL'}
        results['checks'].append(result)
        try:
            capture = captures[identifier]['observation']
            artifact = folder / filename
            result['media'] = file = describe(artifact)
            result['guestNativeSaveSha256'] = capture['export']['guestSha256']
            check(file['sha256'] == result['guestNativeSaveSha256'], 'External file differs from guest native save')
            media = streams(file)
            if identifier in ('F02', 'F03'):
                check(media['video']['codec_name'] == 'vp9' and media['audio']['codec_name'] == 'opus',
                      f'Expected VP9 + Opus WebM, found {media}')
                check('webm' in file['probe']['format']['format_name'], 'Expected WebM container')
                check((media['video']['width'], media['video']['height']) == (1280, 720),
                      f'Wrong output dimensions: {media}')
            if identifier == 'F02':
                check(abs(duration(file) - duration(results['source'])) < .1, 'Transcode duration changed')
                preview = frames(artifact, 12)
                result['decodedFrameHashes'] = [sha256(preview[index]).hexdigest() for index in (0, 6, 11)]
                check(len(set(result['decodedFrameHashes'])) == 3, 'Transcoded video did not change over time')
            if identifier == 'F03':
                start, end = capture['range']
                check(abs(duration(file) - (end - start)) < .095, 'Trim output length does not match requested time range')
                result['frameMatches'] = validate_clip(args.fixture, artifact, start, end)
                check(all(abs(row['matchedSourceFrame'] - row['expectedSourceFrame']) <= 1
                          and row['meanLumaError'] < 4 for row in result['frameMatches']),
                      f'Externally decoded frames do not align with the selected interval: {result["frameMatches"]}')
            if identifier == 'F04':
                check(len(file['probe']['streams']) == 1 and media['audio']['codec_name'] == 'mp3'
                      and file['probe']['format']['format_name'] == 'mp3', f'Expected an audio-only MP3, found {media}')
                check(abs(duration(file) - duration(results['source'])) < .13, 'MP3 duration differs from input')
                result['sourceAudio'] = audio(args.fixture)
                result['savedAudio'] = audio(artifact)
                check(abs(result['sourceAudio']['toneHz'] - 768) <= 1
                      and abs(result['savedAudio']['toneHz'] - result['sourceAudio']['toneHz']) <= 1
                      and min(result['sourceAudio']['toneEnergyFraction'], result['savedAudio']['toneEnergyFraction']) > .7
                      and result['savedAudio']['rms'] > 100, 'Saved MP3 did not decode to the source calibration tone')
            result['status'] = 'PASS'
        except Exception as error:
            result['error'] = str(error)
            failed = True
    results['finishedAt'] = datetime.now(timezone.utc).isoformat()
    (folder / 'media-readback.json').write_text(json.dumps(results, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({'runId': ui['runId'], 'checks': {row['id']: row['status'] for row in results['checks']}}))
    raise SystemExit(1 if failed else 0)


if __name__ == '__main__':
    main()
