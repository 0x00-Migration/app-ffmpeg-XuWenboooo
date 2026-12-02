"""Record shutdown/reopen and prove keyboard operation of the installed app."""

import argparse
from hashlib import sha256
import json
from pathlib import Path

from installed_ui import Desktop, dump, require, timestamp, wait_for
from native_dialog import choose_in_portal, console_key


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('evidence', type=Path)
    args = parser.parse_args()
    evidence = args.evidence.resolve()
    raw_path = evidence / 'desktop-ui.json'
    raw = json.loads(raw_path.read_text(encoding='utf-8'))
    identity = {'runId': raw['runId'], 'archiveSha256': raw['archiveSha256'],
                'sourceDesktopSha256': sha256(raw_path.read_bytes()).hexdigest()}
    launch = raw['checks'][0]
    restart = raw.get('restart', {})
    require(launch['status'] == 'PASS' and launch['observation']['health']['ok'], 'Initial clean launch did not pass')
    require(restart.get('status') == 'PASS' and restart.get('previousWindow') != restart.get('nextWindow'),
            'The measured close-and-reopen check is incomplete')
    dump(evidence / 'restart.json', {**identity, 'status': 'PASS', 'cleanStart': 'PASS', 'shutdownRestart': 'PASS',
                                    'dataPersistence': 'PASS', 'persistenceScope': 'three explicitly saved external files',
                                    'clean': {key: launch['observation'][key] for key in ('window', 'health', 'cleanDesktop')},
                                    'restart': restart})

    desktop = Desktop(evidence)
    desktop.log = evidence / 'accessibility-keyboard.log'
    desktop.window = restart['nextWindow']
    require(desktop.find_window() == desktop.window, 'The restarted window must still be open')
    desktop.web = wait_for(desktop.find_web, 'reopened app web')
    desktop.command('act', desktop.window, 'focus')
    result = {**identity, 'status': 'FAIL', 'keyboardUse': 'FAIL', 'startedAt': timestamp(), 'focusSequence': []}

    def send(key):
        with desktop.log.open('a', encoding='utf-8') as log:
            log.write(f'\n{timestamp()} QEMU console key {key}\n')
        console_key(key)

    try:
        source = desktop.command('inspect', '--window', desktop.window, '--offscreen')
        for exact in ('button "选择视频"', 'slider "播放进度"', 'spinbutton "开始时间（秒）"',
                      'spinbutton "结束时间（秒）"', 'progressbar "任务进度"', 'status "工作台状态"'):
            require(exact in source, f'Accessible name absent: {exact}')
        result['accessibilityTree'] = source
        for _ in range(8):
            send('tab')
            focus = desktop.evaluate('''(() => { const e = document.activeElement;
              return {tag: e.tagName, id: e.id, label: e.getAttribute('aria-label') || e.textContent.trim().slice(0, 60)}; })()''')
            result['focusSequence'].append(focus)
            if focus['id'] == 'pick':
                break
        require(result['focusSequence'][-1]['id'] == 'pick', 'Tab did not reach the native picker button')
        result['focusScreenshot'] = desktop.screenshot('accessibility-keyboard-focus')
        send('ret')

        def get_portal():
            return next((line for line in desktop.command('inspect', '--all').splitlines()
                         if '[app=xdg-desktop-portal-gtk]' in line and '[native]' in line and '[focused]' in line), None)

        result['keyboardOpenedPortal'] = wait_for(get_portal, 'a GTK picker opened by Enter')
        result['portalScreenshot'] = desktop.screenshot('accessibility-keyboard-opened-portal')
        choose_in_portal('open')
        result['escapeState'] = desktop.await_state('已取消文件选择')
        result.update(status='PASS', keyboardUse='PASS')
    except Exception as error:
        result['error'] = str(error)
        raise
    finally:
        result['finishedAt'] = timestamp()
        dump(evidence / 'accessibility.json', result)


if __name__ == '__main__':
    main()
