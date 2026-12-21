"""Check recovery decisions in the bundled Lua runtime, plus live mpv buffering and seeks."""
import argparse
import ctypes as c
import http.server
import json
from pathlib import Path
import tempfile
import threading
import time


def run(mpv, directory, assets):
    for name, result, arguments in [
        ('create', c.c_void_p, []),
        ('set_option_string', c.c_int, [c.c_void_p, c.c_char_p, c.c_char_p]),
        ('initialize', c.c_int, [c.c_void_p]),
        ('get_property_string', c.c_void_p, [c.c_void_p, c.c_char_p]),
        ('set_property', c.c_int, [c.c_void_p, c.c_char_p, c.c_int, c.c_void_p]),
        ('free', None, [c.c_void_p]),
        ('command', c.c_int, [c.c_void_p, c.POINTER(c.c_char_p)]),
        ('terminate_destroy', None, [c.c_void_p]),
    ]:
        function = getattr(mpv, 'mpv_' + name)
        function.restype, function.argtypes = result, arguments
    player = mpv.mpv_create()

    def property(name):
        pointer = mpv.mpv_get_property_string(player, name.encode())
        if not pointer:
            return ''
        try:
            return c.string_at(pointer).decode()
        finally:
            mpv.mpv_free(pointer)

    def command(*args):
        values = (c.c_char_p * (len(args) + 1))(*[str(arg).encode() for arg in args], None)
        assert mpv.mpv_command(player, values) >= 0, args

    def wait_for(predicate, label, timeout=12):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(.05)
        raise AssertionError(f'{label}, position={position()}, buffering={property("paused-for-cache")}, recovery={recovery_state()}')

    def position():
        return float(property('time-pos') or 0)

    def recovery_state():
        return json.loads(property('user-data/stremio-playback-recovery') or '{}')

    release_data = threading.Event()
    try:
        for key, value in {'config': 'no', 'load-scripts': 'no', 'terminal': 'no', 'ao': 'null',
                           'vo': 'null', 'cache': 'yes', 'cache-pause-initial': 'no'}.items():
            assert mpv.mpv_set_option_string(player, key.encode(), value.encode()) >= 0, key
        assert mpv.mpv_initialize(player) >= 0
        detector = assets / 'playback_recovery.lua'
        test_script = directory / 'playback_recovery_test.lua'
        test_script.write_text(Path(__file__).with_suffix('.lua').read_text().replace(
            'RECOVERY_SCRIPT', json.dumps(detector.as_posix(), ensure_ascii=False)), encoding='utf-8')
        command('load-script', test_script)
        wait_for(lambda: property('user-data/stremio-recovery-test'), 'Lua assertions finished')
        result = json.loads(property('user-data/stremio-recovery-test'))
        assert result == 'pass', result
        print('PASS: exact and short seeks, audio fallback, cooldown, failure and cancellation.', flush=True)
        # Hold only the recovery script's view of the clock. Keep real mpv events,
        # asynchronous commands, reloads and user-data serialization in this test.
        instrumented = directory / 'expanded_recovery_test.lua'
        instrumented.write_text("""
local original_number = mp.get_property_number
mp.get_property_number = function(name, fallback)
    if name == 'time-pos' and mp.get_property_native('user-data/test-hold-clock', false) then
        return 4.25
    end
    return original_number(name, fallback)
end
""" + detector.read_text(encoding='utf-8'), encoding='utf-8')
        command('load-script', instrumented)
        wait_for(lambda: recovery_state().get('state') == 'watching', 'Recovery script registered')

        frame = b'FRAME\n' + bytes([64] * (32 * 32) + [128] * (32 * 32 // 2))
        header = b'YUV4MPEG2 W32 H32 F25:1 Ip A1:1 C420jpeg\n'
        content = header + frame * 600
        local_file = directory / 'video.y4m'
        local_file.write_bytes(content)

        class Stream(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_GET(self):
                self.send_response(200)
                self.send_header('Content-Length', str(len(content)))
                self.end_headers()
                boundary = len(header) + len(frame) * 100
                try:
                    self.wfile.write(content[:boundary])
                    release_data.wait(25)
                    self.wfile.write(content[boundary:])
                except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                    pass

        with http.server.ThreadingHTTPServer(('127.0.0.1', 0), Stream) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                command('loadfile', f'http://127.0.0.1:{server.server_port}/video.y4m')
                wait_for(lambda: position() > 1, 'Stream playback started')
                wait_for(lambda: property('paused-for-cache') == 'yes', 'Network underrun')
                time.sleep(6)
                assert property('paused-for-cache') == 'yes' and recovery_state()['attempts'] == 0
                release_data.set()
                wait_for(lambda: position() > 5 and property('paused-for-cache') == 'no', 'Normal buffering recovered')
            finally:
                release_data.set()
                server.shutdown()
        command('loadfile', local_file)
        wait_for(lambda: property('path').endswith('video.y4m') and position() > .2 and position() < 3,
                 'Local playback started')
        command('set', 'pause', 'yes')
        time.sleep(6)
        assert recovery_state()['attempts'] == 0
        command('no-osd', 'seek', '4.25', 'absolute+exact')
        wait_for(lambda: 4.2 <= position() <= 4.4, 'Bundled player supports exact in-place seeking')
        command('set', 'pause', 'no')
        wait_for(lambda: position() > 7, 'Progress before simulated stall')
        assert mpv.mpv_set_property(player, b'user-data/test-hold-clock', 3, c.byref(c.c_int(1))) >= 0
        wait_for(lambda: recovery_state().get('state') == 'recovering', 'Stall triggered a real seek')
        assert recovery_state()['incident']['position'] == 4.25
        assert mpv.mpv_set_property(player, b'user-data/test-hold-clock', 3, c.byref(c.c_int(0))) >= 0
        wait_for(lambda: recovery_state().get('state') == 'recovered', 'Playback advanced after resync')
        incident = recovery_state()['incident']
        assert incident['outcome'] == 'recovered' and incident['steps'][0]['detail'] == 'resync'
        assert 'video.y4m' not in json.dumps(incident)
        command('loadfile', local_file)
        wait_for(lambda: recovery_state().get('attempts') == 0 and .2 < position() < 3, 'Reload with fresh counters')
        assert recovery_state()['incident'] == incident
        print('PASS: native seek and retained stall details across a real file reload.')
        command('set', 'pause', 'yes')
        assert mpv.mpv_set_property(player, b'user-data/stremio-playback-recovery-enabled', 3, c.byref(c.c_int(0))) >= 0
        wait_for(lambda: recovery_state().get('state') == 'off', 'Recovery disabled while paused')
        print('PASS: network buffering resumes on its own, pause stays paused, exact seek keeps the file loaded, toggle works.')
    finally:
        release_data.set()
        mpv.mpv_terminate_destroy(player)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--dll', required=True)
    args = parser.parse_args()
    mpv = c.CDLL(str(Path(args.dll).resolve()))
    try:
        with tempfile.TemporaryDirectory(prefix='stremio-recovery-') as directory:
            run(mpv, Path(directory), Path(__file__).resolve().parents[1] / 'src/stremio_app/ezra_assets')
    finally:
        c.windll.kernel32.FreeLibrary(c.c_void_p(mpv._handle))
