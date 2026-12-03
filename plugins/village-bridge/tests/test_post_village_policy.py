"""Cross-language operator-policy truth table; synthetic local files only."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

import pytest

ROOT = Path(__file__).resolve().parents[3]
spec = importlib.util.spec_from_file_location('av_test_post_village', ROOT / 'plugins/village-bridge/_post_village_policy.py')
policy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(policy)
FIXTURES = json.loads((ROOT / 'scripts/tests/fixtures/post-village-policy.json').read_text())

class PolicyTest(unittest.TestCase):
    def test_shared_truth_table_all_nine_keys(self):
        self.assertEqual(policy.KEYS, set(FIXTURES['keys']))
        for fixture in FIXTURES['cases']:
            with self.subTest(name=fixture['name']), tempfile.TemporaryDirectory() as directory:
                home = Path(directory); (home / 'av-events').mkdir()
                (home / 'av-events/post-village-policy.json').write_text(fixture['raw'])
                self.assertEqual(policy.read_policy(home)[0], 'ok' if fixture['valid'] else 'invalid')
                for key in FIXTURES['keys']:
                    self.assertEqual(policy.allowed(home, key, policy.INDIA_END), key in fixture['enabled'])

    def test_cutoff_missing_symlink_and_invalid_clock(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            for key in FIXTURES['keys']:
                self.assertTrue(policy.allowed(home, key, policy.INDIA_END - .001))
                self.assertFalse(policy.allowed(home, key, policy.INDIA_END))
                self.assertFalse(policy.allowed(home, key, policy.INDIA_END + .001))
            (home / 'av-events').mkdir(); other = home / 'other'
            other.write_text('{"version":1,"enabled":["daily_digest"]}')
            (home / 'av-events/post-village-policy.json').symlink_to(other)
            self.assertFalse(policy.allowed(home, 'daily_digest'))
            self.assertFalse(policy.allowed(home, 'daily_digest', float('nan')))

    def test_admin_hold_blocks_an_explicit_allow_without_mutating_files(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory); (home / 'av-events').mkdir(); (home / 'cron').mkdir()
            raw = '{"version":1,"enabled":["zzz_pairs"]}'
            target = home / 'av-events/post-village-policy.json'; target.write_text(raw)
            (home / 'cron/jobs.json').write_text(json.dumps({'jobs': [{'id': 'aaaaaaaaaaaa', 'name': 'Edge — zzz pairs', 'enabled': True}]}))
            (home / 'av-events/job-holds.json').write_text(json.dumps({'holds': {'aaaaaaaaaaaa': 'paused'}, 'by': {'aaaaaaaaaaaa': 'admin'}}))
            self.assertTrue(policy.allowed(home, 'zzz_pairs'))
            self.assertFalse(policy.runtime_allowed(home, 'zzz_pairs'))
            self.assertEqual(target.read_text(), raw)

    def test_autonomy_gate_uses_exact_canonical_reader_and_revocation_is_effective(self):
        import hashlib
        import shutil
        source = ROOT / 'skills/zzzbot/scripts/zzz_autonomy_runner.py'
        spec = importlib.util.spec_from_file_location('av_test_autonomy_policy', source)
        runner = importlib.util.module_from_spec(spec); spec.loader.exec_module(runner)
        canonical = ROOT / 'plugins/village-bridge/_post_village_policy.py'
        self.assertEqual(runner.POLICY_READER_SHA256, hashlib.sha256(canonical.read_bytes()).hexdigest())
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory); (home / 'av-events').mkdir()
            installed = home / 'plugins/village-bridge/_post_village_policy.py'; installed.parent.mkdir(parents=True)
            shutil.copyfile(canonical, installed)
            target = home / 'av-events/post-village-policy.json'
            self.assertFalse(runner._post_village_allowed(home))
            from unittest.mock import patch
            with patch.object(runner, '_activity') as activity, patch.object(runner, '_model_route') as model:
                runner.run(home)
                activity.assert_not_called(); model.assert_not_called()
            target.write_text('{"version":1,"enabled":["zzz_event_autonomy"]}')
            self.assertTrue(runner._post_village_allowed(home))
            target.unlink(); self.assertFalse(runner._post_village_allowed(home))
            target.write_text('{"version":1,"enabled":["zzz_event_autonomy"]}')
            installed.write_text('raise RuntimeError("never execute mismatched helper")')
            self.assertFalse(runner._post_village_allowed(home))


class ImagePolicyTest(unittest.TestCase):
    """The box image's root-owned policy (v3 O4): the same rule as the TypeScript reader
    (skills/index-network/scripts/post-village-policy.ts IMAGE_POLICY_FILE). Tests point it at a file of their own."""

    ALL = json.dumps({'version': 1, 'enabled': sorted(FIXTURES['keys'])})

    def setUp(self):
        import os
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.home = root / 'home'; (self.home / 'av-events').mkdir(parents=True)
        self.image = root / 'opt-av-box' / 'post-village-policy.json'; self.image.parent.mkdir()
        self.root = root
        self.saved = (policy._image_file, policy._image_owner)
        policy._image_file = str(self.image); policy._image_owner = os.geteuid()

    def tearDown(self):
        policy._image_file, policy._image_owner = self.saved
        self.tmp.cleanup()

    def write_image(self, text, mode=0o644):
        import os
        self.image.write_text(text); os.chmod(self.image, mode)

    def reads_home(self, call):
        """Whether `call` reads the home file: its atime is set before its mtime, and a read moves it."""
        import os
        target = self.home / 'av-events/post-village-policy.json'
        meta = os.stat(target)
        old = meta.st_mtime - 86400
        os.utime(target, (old, meta.st_mtime))
        call()
        return os.stat(target).st_atime != old

    def test_constant(self):
        self.assertEqual(policy.IMAGE_POLICY_FILE, '/opt/av-box/post-village-policy.json')

    def test_no_image_file_is_todays_reader(self):
        for missing in (self.image, self.root / 'no-such-folder' / 'post-village-policy.json'):
            policy._image_file = str(missing)
            target = self.home / 'av-events/post-village-policy.json'
            if target.exists():
                target.unlink()
            self.assertEqual(policy.read_policy(self.home), ('missing', None))
            target.write_text('{"version":1,"enabled":["zzz_pairs"]}')
            self.assertEqual(policy.read_policy(self.home), ('ok', {'version': 1, 'enabled': ['zzz_pairs']}))
            target.write_text('{"version":1,"enabled":["nope"]}')
            self.assertEqual(policy.read_policy(self.home), ('invalid', None))
        target.write_text(self.ALL)
        self.assertTrue(self.reads_home(lambda: policy.read_policy(self.home)))  # the detector's control

    def test_image_file_overrides_home_file(self):
        (self.home / 'av-events/post-village-policy.json').write_text(self.ALL)
        self.write_image('{"version":1,"enabled":["zzz_pairs"]}')
        self.assertEqual(policy.read_policy(self.home), ('ok', {'version': 1, 'enabled': ['zzz_pairs']}))
        for key in FIXTURES['keys']:
            self.assertEqual(policy.allowed(self.home, key, policy.INDIA_END), key == 'zzz_pairs')
        self.assertFalse(self.reads_home(lambda: [policy.allowed(self.home, k, policy.INDIA_END) for k in FIXTURES['keys']]))

    def test_image_file_that_fails_refuses_everything_and_home_is_not_read(self):
        import os
        def link():
            real = self.root / 'real.json'; real.write_text(self.ALL); os.chmod(real, 0o644); self.image.symlink_to(real)
        def other_owner():
            self.write_image(self.ALL); policy._image_owner = os.geteuid() + 1
        cases = {
            'other owner': other_owner,
            'group-writable': lambda: self.write_image(self.ALL, 0o664),
            'other-writable': lambda: self.write_image(self.ALL, 0o646),
            'link': link,
            'directory': lambda: self.image.mkdir(),
            'over 4096 bytes': lambda: self.write_image('{"version":1,"enabled":["zzz_pairs"]}' + ' ' * 4100),
            'bad json': lambda: self.write_image('{"version":1,"enabled":['),
            'unknown key': lambda: self.write_image('{"version":1,"enabled":["zzz_pairs","everything"]}'),
            'duplicate key': lambda: self.write_image('{"version":1,"enabled":[],"enabled":["zzz_pairs"]}'),
        }
        for name, set_up in cases.items():
            with self.subTest(name=name):
                (self.home / 'av-events/post-village-policy.json').write_text(self.ALL)
                if self.image.is_symlink() or self.image.is_file():
                    self.image.unlink()
                elif self.image.is_dir():
                    self.image.rmdir()
                policy._image_owner = os.geteuid()
                set_up()
                self.assertEqual(policy.read_policy(self.home), ('invalid', None))
                for key in FIXTURES['keys']:
                    self.assertFalse(policy.allowed(self.home, key, policy.INDIA_END))
                    self.assertFalse(policy.runtime_allowed(self.home, key, policy.INDIA_END))
                self.assertFalse(self.reads_home(lambda: [policy.runtime_allowed(self.home, k, policy.INDIA_END) for k in FIXTURES['keys']]))

    def test_lstat_error_other_than_missing_is_invalid(self):
        (self.root / 'a-file').write_text('x')
        policy._image_file = str(self.root / 'a-file' / 'post-village-policy.json')
        (self.home / 'av-events/post-village-policy.json').write_text(self.ALL)
        self.assertEqual(policy.read_policy(self.home), ('invalid', None))


# The shared vectors: skills/index-network/scripts/tests/post-village-image-policy.test.ts reads the same file, so the
# two readers give one answer for each image file (a dangling link, a byte order mark and the rest).
IMAGE_VECTORS = json.loads((ROOT / 'skills/index-network/scripts/tests/post-village-image-policy-vectors.json').read_text())


def test_shared_vectors_home_file_enables_every_key():
    assert set(json.loads(IMAGE_VECTORS['home_all'])['enabled']) == policy.KEYS
    assert IMAGE_VECTORS['cases']


def _place_image(spec, root):
    """Puts the vector's image file (or its absence) under `root`; returns the path the reader is pointed at."""
    import base64
    import os
    image = root / 'opt-av-box' / 'post-village-policy.json'
    mode = int(spec.get('mode', '0644'), 8)
    kind = spec['kind']
    if kind == 'file':
        raw = base64.b64decode(spec['base64']) if 'base64' in spec else spec['text'].encode('utf-8')
        if 'pad_to' in spec:
            raw += b' ' * (spec['pad_to'] - len(raw))
        image.write_bytes(raw); os.chmod(image, mode)
    elif kind == 'link_to_valid':
        real = root / 'real.json'; real.write_text(spec['text']); os.chmod(real, 0o644); image.symlink_to(real)
    elif kind == 'dangling_link':
        image.symlink_to(root / 'no-such-target.json')
    elif kind == 'directory':
        image.mkdir()
    elif kind == 'fifo':
        os.mkfifo(image); os.chmod(image, mode)
    elif kind == 'not_a_directory':
        (root / 'a-file').write_text('x')
        image = root / 'a-file' / 'post-village-policy.json'
    elif kind == 'missing_folder':
        image = root / 'no-such-folder' / 'post-village-policy.json'
    elif kind != 'missing':
        raise AssertionError(f'unknown image kind {kind}')
    return image


def _reads_home(target, call):
    """Whether `call` reads the home file: its atime is set a day before its mtime, and a read moves it."""
    import os
    meta = os.stat(target)
    old = meta.st_mtime_ns - 86400 * 10**9
    os.utime(target, ns=(old, meta.st_mtime_ns))
    call()
    return os.stat(target).st_atime_ns != old


@pytest.mark.parametrize('case', IMAGE_VECTORS['cases'], ids=[case['name'] for case in IMAGE_VECTORS['cases']])
def test_shared_image_policy_vector(case, tmp_path, monkeypatch):
    import os
    if case['image'].get('skip_as_root') and os.geteuid() == 0:
        pytest.skip('root reads a 0000 file')
    root = tmp_path.resolve()
    home = root / 'home'; (home / 'av-events').mkdir(parents=True); (root / 'opt-av-box').mkdir()
    (home / 'cron').mkdir(); (home / 'cron/jobs.json').write_text(json.dumps({'jobs': []}))
    target = home / 'av-events/post-village-policy.json'
    if case['home'] == 'all':
        target.write_text(IMAGE_VECTORS['home_all'])
    elif case['home'] == 'invalid':
        target.write_text(IMAGE_VECTORS['home_invalid'])
    image = _place_image(case['image'], root)
    monkeypatch.setattr(policy, '_image_file', str(image))
    monkeypatch.setattr(policy, '_image_owner', os.geteuid() + 1 if case['image'].get('owner') == 'other' else os.geteuid())
    want = case['want']
    status, read = policy.read_policy(home)
    assert status == want['status']
    if want['status'] == 'ok':
        assert read == {'version': 1, 'enabled': want['enabled']}
        assert list(read['enabled']) == want['enabled']
    else:
        assert read is None
    for key in sorted(policy.KEYS):
        allowed = want['status'] == 'ok' and key in want['enabled']
        assert (key, policy.allowed(home, key, policy.INDIA_END)) == (key, allowed)
        assert (key, policy.runtime_allowed(home, key, policy.INDIA_END)) == (key, allowed)
    if want['home_read'] is not None:
        assert _reads_home(target, lambda: [policy.runtime_allowed(home, k, policy.INDIA_END) for k in policy.KEYS]) \
            is want['home_read']
