"""私有 user/mount namespace 内的工具迁盘、真实bind、锁与中断恢复。"""
import importlib.util
import contextlib
import fcntl
import errno
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
import uuid

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / 'ci/storage-recovery'


def load(name):
    spec = importlib.util.spec_from_file_location('test_store_' + name.replace('-', '_'), SCRIPTS / (name + '.py'))
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    return module


class FingerprintCancellationTests(unittest.TestCase):
    def test_cancel_during_large_file_hash_stops_before_reading_rest(self):
        module = load('tools-storage')
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory); (path / 'large').write_bytes(b'x' * (3 * 1048576))
            checks = []
            def cancelled():
                checks.append(True)
                return len(checks) == 4
            class Installer:
                def verify_tool_tree(self, path): pass
            with patch.object(module, 'cancelled', cancelled), patch.object(module, 'identity', lambda p: [p.stat().st_dev, p.stat().st_ino]):
                with self.assertRaisesRegex(module.Refused, 'cancelled'):
                    module.fingerprint(path, Installer())
            self.assertEqual(len(checks), 4)


class ConsumerRoutingTests(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location('routing_controller', ROOT / 'ci/gateway-entry-controller.py')
        self.c = importlib.util.module_from_spec(spec); spec.loader.exec_module(self.c)

    def test_missing_launcher_preserves_old_argv_only_before_configuration_or_adopt(self):
        args = ['/opt/harbor-storage-tools/node/bin/node', '--eval', 'original code']
        with patch.object(Path, 'lstat', side_effect=FileNotFoundError), patch.object(self.c, 'legacy_tools_mode', return_value=True):
            self.assertIs(self.c.tools_argv(args), args)
        with patch.object(Path, 'lstat', side_effect=FileNotFoundError), patch.object(self.c, 'legacy_tools_mode', return_value=False):
            with self.assertRaisesRegex(RuntimeError, 'launcher_missing'): self.c.tools_argv(args)

    def test_installed_launcher_wraps_original_argv_and_rejects_untrusted_inode(self):
        from types import SimpleNamespace
        import stat
        args = ['/opt/harbor-storage-tools/node/bin/node', '/fixed/app.mjs', 'original action']
        info = SimpleNamespace(st_mode=stat.S_IFREG | 0o644, st_uid=0, st_nlink=1)
        with patch.object(Path, 'lstat', return_value=info), patch.object(self.c, 'trusted_parents'):
            self.assertEqual(self.c.tools_argv(args), ['/usr/bin/python3', '-I', '-B',
                '/usr/local/lib/harbor/storage-recovery/tools-storage.py', 'run', '--', *args])
            info.st_mode |= 0o022
            with self.assertRaisesRegex(RuntimeError, 'launcher_untrusted'): self.c.tools_argv(args)

    def test_enabled_installer_execs_fixed_coordinator_instead_of_appearing_as_active_installer(self):
        from types import SimpleNamespace
        import stat
        b = load('install-tools')
        fake = SimpleNamespace(configuration=lambda: ({'enabled': True}, 'approved'))
        info = SimpleNamespace(st_mode=stat.S_IFREG | 0o644, st_uid=0, st_nlink=1)
        with tempfile.TemporaryFile() as file, patch.object(os.path, 'lexists', return_value=True), \
                patch.object(b, 'trusted_directory', side_effect=lambda path: os.dup(file.fileno())), \
                patch.object(b.os, 'open', side_effect=lambda *args, **kwargs: os.dup(file.fileno())), \
                patch.object(b.os, 'fstat', return_value=info), \
                patch.object(importlib.util, 'spec_from_file_location') as spec, \
                patch.object(importlib.util, 'module_from_spec', return_value=fake), \
                patch.object(b.os, 'execve') as execute:
            with self.assertRaisesRegex(b.Refused, 'exec_returned'): b.managed_entry('install-pg')
            execute.assert_called_once_with('/usr/bin/python3', ['/usr/bin/python3', '-I', '-B',
                '/usr/local/lib/harbor/storage-recovery/tools-storage.py', 'install-pg'], b.ENV)

    def test_all_three_calling_boundaries_use_the_cancellation_runner_for_managed_tools(self):
        from types import SimpleNamespace
        modules = [self.c]
        for name in ['local-assurance-deploy', 'deploy-wrapper']:
            spec = importlib.util.spec_from_file_location('routing_' + name.replace('-', '_'), ROOT / 'ci' / (name + '.py'))
            module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module); modules.append(module)
        argv = ['/opt/harbor-storage-tools/node/bin/node', '/fixed/operation.mjs']
        prefix = ['/usr/bin/python3', '-I', '-B', '/usr/local/lib/harbor/storage-recovery/tools-storage.py', 'run', '--']
        for module in modules:
            calls = []
            fake = SimpleNamespace(run_with_cancellation=lambda *args, **kwargs: calls.append((args, kwargs)) or 'completed')
            with patch.object(module, 'tools_argv', return_value=prefix + argv), \
                    patch.object(importlib.util, 'spec_from_file_location'), \
                    patch.object(importlib.util, 'module_from_spec', return_value=fake), \
                    patch.object(module.subprocess, 'run', side_effect=AssertionError('must not SIGKILL the launcher at timeout')):
                self.assertEqual(module.tools_run(argv, input='original', timeout=37, capture_output=True, text=True), 'completed')
            self.assertEqual(calls, [((prefix + argv,), {'input': 'original', 'timeout': 37, 'capture_output': True, 'text': True})])

    def test_cancellation_runner_preserves_io_environment_exit_and_check_semantics(self):
        s = load('tools-storage')
        program = "import os,sys;sys.stdout.write(sys.stdin.read()+os.environ['FIXTURE']);sys.stderr.write('diagnostic');sys.exit(7)"
        argv = [sys.executable, '-c', program]
        result = s.run_with_cancellation(argv, input='payload', capture_output=True, text=True,
                                         env={'FIXTURE': 'original'}, timeout=5)
        self.assertEqual((result.returncode, result.stdout, result.stderr), (7, 'payloadoriginal', 'diagnostic'))
        with self.assertRaises(subprocess.CalledProcessError) as failed:
            s.run_with_cancellation([sys.executable, '-c', 'raise SystemExit(7)'], capture_output=True, check=True, timeout=5)
        self.assertEqual(failed.exception.returncode, 7)


class LegacyHostCompatibilityTests(unittest.TestCase):
    def test_instance_lock_precedes_exclusive_tools_lease(self):
        s = load('tools-storage'); events = []
        @contextlib.contextmanager
        def guard(name):
            events.append(name + ':enter')
            try: yield
            finally: events.append(name + ':exit')
        with patch.object(s, 'instance_lease', side_effect=lambda: guard('instance')), \
             patch.object(s, 'lease', side_effect=lambda exclusive: guard('tools')), \
             patch.object(s, 'no_abandoned_launches'), patch.object(s, 'configuration', return_value=(None, None)):
            self.assertEqual(s.operate('restore-views'), {'status': 'legacy'})
        self.assertEqual(events, ['instance:enter', 'tools:enter', 'tools:exit', 'instance:exit'])

    def test_existing_schedule_uses_dropin_and_retains_original_unit_configuration(self):
        s = load('tools-storage')
        dropin = Path('/etc/systemd/system/harbor-postgres-backup-schedule.service.d/95-tools-storage.conf')
        self.assertIn(dropin, s.CONSUMERS)
        self.assertNotIn(Path('/etc/systemd/system/harbor-postgres-schedule.service'), s.CONSUMERS)
        text = (SCRIPTS / 'schedule-storage.service.example').read_text()
        self.assertIn('ExecStart=\nExecStart=/usr/bin/python3 -I -B ', text)
        self.assertIn('tools-storage.py run -- /opt/harbor-storage-tools/node/bin/node ', text)
        self.assertIn('storage-backup.mjs schedule', text)
        self.assertNotIn('Environment', text)
        self.assertNotIn('Restart=', text)

    def test_new_schedule_service_keeps_restart_stop_and_resource_policy(self):
        text = (SCRIPTS / 'schedule.service.example').read_text()
        for line in ['Type=simple', 'User=root', 'Group=root', 'UMask=0077',
                     'CPUQuota=100%', 'Nice=10', 'IOWeight=10', 'Restart=on-failure',
                     'RestartSec=30', 'TimeoutStopSec=infinity', 'KillSignal=SIGTERM',
                     'KillMode=mixed', 'SendSIGKILL=no', 'StartLimitIntervalSec=300',
                     'StartLimitBurst=3', 'WantedBy=multi-user.target',
                     'Requires=harbor-storage-tools-views.service',
                     'After=harbor-storage-tools-views.service']:
            self.assertIn(line, text.splitlines())
        starts = [line for line in text.splitlines() if line.startswith('ExecStart=')]
        self.assertEqual(starts, ['ExecStart=/usr/bin/python3 -I -B '
            '/usr/local/lib/harbor/storage-recovery/tools-storage.py run -- '
            '/opt/harbor-storage-tools/node/bin/node '
            '/opt/harbor-storage-tools/app/storage-backup.mjs schedule'])

    def test_enabling_new_unit_adds_required_edge_without_rewriting_pinned_host_unit(self):
        with tempfile.TemporaryDirectory(prefix='harbor-tools-unit-') as directory:
            root = Path(directory); units = root / 'etc/systemd/system'; units.mkdir(parents=True)
            host = units / 'harbor-pg-storage-start.service'
            original = b'[Service]\nType=oneshot\nExecStart=/bin/true\n'
            host.write_bytes(original)
            (units / 'harbor-entry-runtime.service').write_bytes(original)
            unit = units / 'harbor-storage-tools-views.service'
            unit.write_bytes((SCRIPTS / 'tools-views.service.example').read_bytes())
            subprocess.run(['/usr/bin/systemctl', '--root=' + str(root), 'enable', unit.name],
                           check=True, capture_output=True, timeout=10)
            required = units / (host.name + '.requires') / unit.name
            self.assertTrue(required.is_symlink())
            self.assertEqual((root / os.readlink(required).lstrip('/')).resolve(), unit.resolve())
            self.assertEqual(host.read_bytes(), original)

    def test_boot_restores_tools_after_entry_guard_before_storage_host_and_writers(self):
        text = (SCRIPTS / 'tools-views.service.example').read_text()
        self.assertIn('Requires=harbor-entry-runtime.service', text)
        self.assertIn('RequiredBy=harbor-pg-storage-start.service', text)
        self.assertIn('After=local-fs.target harbor-entry-runtime.service', text)
        before = next(line for line in text.splitlines() if line.startswith('Before=')).split('=', 1)[1].split()
        self.assertTrue({'harbor-pg-storage-start.service', 'harbor-pg-storage-online.service',
                         'harbor-postgres-maintain-base.service'} <= set(before))


@unittest.skipUnless(os.geteuid() == 0 and os.environ.get('HARBOR_PRIVATE_MOUNT_TEST') == '1',
                     'requires an explicitly owned user/mount namespace')
class StoreTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='harbor-tools-store-')
        self.base = Path(self.temp.name)
        self.s = load('tools-storage'); self.r = load('rotate-tools'); self.b = self.r.b
        self.s.CONTROL = self.base / 'control'; self.s.CONFIG = self.base / 'config.json'
        self.s.INSTANCE_LOCK = self.base / 'instance.lock'
        self.s.DATA = self.base / 'disk/tools'; self.s.DATA.parent.mkdir()
        self.s.CANONICAL = self.base / 'canonical'; self.s.LEGACY_HISTORY = self.base / 'history'
        self.s.CANONICAL.mkdir(mode=0o755); self.s.LEGACY_HISTORY.mkdir(mode=0o700)
        self.b.PROFILE = self.base / 'profile.json'; self.r.APPROVAL = self.base / 'approval.json'
        self.s.PROFILE = self.b.PROFILE
        self.patches = []
        self.addCleanup(self.cleanup)
        def owned_directory(path):
            # Only the /tmp ancestor trust boundary is replaced; real inode, modes,
            # no-follow and root ownership inside this test-owned tree remain checked.
            path = Path(path)
            self.assertTrue(path == self.base or self.base in path.parents)
            fd = os.open(self.base, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                for part in path.relative_to(self.base).parts:
                    child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                    os.close(fd); fd = child
                    info = os.fstat(fd)
                    if info.st_uid != 0 or info.st_mode & 0o022: raise self.s.Refused('directory_untrusted')
                return fd
            except BaseException:
                os.close(fd); raise
        self.owned_directory = owned_directory
        self.patch(self.s, 'directory', owned_directory)
        self.patch(self.b, 'trusted_directory', owned_directory)
        self.patch(self.s, 'disk', lambda config: None)
        self.patch(self.s, 'consumers', lambda config: None)
        self.patch(self.s, 'load', lambda name: self.r if name == 'rotate-tools' else self.b if name == 'install-tools' else self.fail(name))
        self.patch(self.r, 'no_jobs', lambda *args, **kwargs: None)
        self.patch(self.b, 'image_identity', lambda config: ('image1', 'image2'))
        self.patch(self.b, 'verify_copy', self.verify)
        self.old = self.profile('a'); self.new = self.profile('b')
        self.b.PROFILE.write_text(json.dumps(self.old)); self.b.PROFILE.chmod(0o600)
        self.make_tree(self.s.CANONICAL, self.old)
        self.history_id = str(uuid.uuid4()); entry = self.s.LEGACY_HISTORY / self.history_id
        entry.mkdir(mode=0o700); self.make_tree(entry / 'previous', self.profile('c'))
        raw = (json.dumps({'oldIdentity': self.s.identity(entry / 'previous'), 'status': 'accepted',
                           'direction': 'prepare', 'profileTarget': 'new'}) + '\n').encode()
        (entry / 'journal.json').write_bytes(raw); (entry / 'journal.json').chmod(0o600)
        self.original_journal = raw
        self.config = {'version': 1, 'enabled': True, 'id': str(uuid.uuid4()), 'diskUuid': str(uuid.uuid4()),
                       'source': {'currentIdentity': self.s.identity(self.s.CANONICAL),
                                  'profileSha256': self.s.digest(self.b.PROFILE.read_bytes()),
                                  'receiptSha256': self.s.digest((self.s.CANONICAL / 'installation.json').read_bytes()),
                                  'history': {self.history_id: {'previousIdentity': self.s.identity(entry / 'previous'),
                                                              'journalSha256': self.s.digest(raw)}}},
                       'consumers': {str(path): 'a' * 64 for path in self.s.CONSUMERS},
                       'helpers': {name: 'a' * 64 for name in self.s.HELPERS}}
        self.write_config()

    def patch(self, obj, name, value):
        handle = patch.object(obj, name, value); handle.start(); self.patches.append(handle)

    def cleanup(self):
        for path in [self.s.CANONICAL, self.s.LEGACY_HISTORY]:
            if self.s.mounted(path): subprocess.run(['/usr/bin/umount', str(path)], check=True, capture_output=True)
        for handle in reversed(self.patches): handle.stop()
        self.temp.cleanup()

    def write_config(self):
        self.s.CONFIG.write_text(json.dumps(self.config)); self.s.CONFIG.chmod(0o600)

    def profile(self, char):
        return {'version': 1, 'businessImage': 'registry.invalid/b@sha256:' + char * 64,
                'infrastructureImage': 'registry.invalid/p@sha256:' + char * 64,
                'revision': char * 40, 'nodeVersion': 'v24.21.0'}

    def make_tree(self, path, config):
        path.mkdir(mode=0o755, exist_ok=True)
        (path / 'code.mjs').write_text(config['revision'])
        receipt = {**config, 'sourceDigest': '7' * 64, 'nodeDigest': '8' * 64}
        (path / 'installation.json').write_text(json.dumps(receipt)); (path / 'installation.json').chmod(0o600)
        (path / 'postgres').mkdir(exist_ok=True)
        (path / 'postgres/installation.json').write_text(json.dumps({**config, 'postgresHostToolsInstalled': True,
                                                                   'privateClusterBackupVerified': True}))
        (path / 'postgres/installation.json').chmod(0o600)

    def verify(self, path, config):
        code = path / 'code.mjs' if (path / 'code.mjs').exists() else path / 'app/code.mjs'
        self.assertEqual(code.read_text(), config['revision'])
        return {'revision': config['revision'], 'sourceDigest': '7' * 64, 'nodeVersion': config['nodeVersion'], 'nodeDigest': '8' * 64}

    def adopt(self):
        self.assertEqual(self.s.operate('adopt')['status'], 'ready')
        self.s.views(self.s.state())

    def approval(self):
        self.approved = {'version': 1, 'id': str(uuid.uuid4()), 'expected': {
            'profileSha256': self.s.digest(self.b.PROFILE.read_bytes()),
            'receiptSha256': self.s.digest((self.s.DATA / 'current/installation.json').read_bytes()),
            'treeIdentity': self.s.identity(self.s.DATA / 'current')}, 'nextTools': self.new}
        self.r.APPROVAL.write_text(json.dumps(self.approved)); self.r.APPROVAL.chmod(0o600)

    def test_actual_bind_adopt_preserves_sources_and_exact_historical_journal(self):
        old_id = self.s.identity(self.s.CANONICAL)
        self.adopt()
        self.assertNotEqual(self.s.identity(self.s.CANONICAL), old_id)
        backup = self.s.CANONICAL.with_name('.' + self.s.CANONICAL.name + '-adopt-' + self.config['id'])
        self.assertEqual(self.s.identity(backup), old_id)
        self.assertEqual((self.s.CONTROL / 'rotations' / self.history_id / 'journal.json').read_bytes(), self.original_journal)
        self.s.operate('adopt')
        subprocess.run(['/usr/bin/umount', str(self.s.CANONICAL)], check=True, capture_output=True)
        self.assertEqual(list(self.s.CANONICAL.iterdir()), [])
        with self.assertRaisesRegex(self.s.Refused, 'view_mismatch'): self.s.views(self.s.state())

    def test_adopt_resumes_after_copy_publish_and_partial_bind_refresh(self):
        rename = self.r.rename
        def crash_after_publish(origin, target):
            rename(origin, target)
            if target == self.s.DATA / 'current': raise InterruptedError('copy published')
        with patch.object(self.r, 'rename', side_effect=crash_after_publish), self.assertRaises(InterruptedError):
            self.s.operate('adopt')
        self.assertEqual(self.s.state()['phase'], 'copying')
        rebind = self.s.rebind
        def crash_after_bind(target, physical, permitted):
            rebind(target, physical, permitted)
            if target == self.s.CANONICAL: raise InterruptedError('one view refreshed')
        with patch.object(self.s, 'rebind', side_effect=crash_after_bind), self.assertRaises(InterruptedError):
            self.s.operate('adopt')
        self.assertEqual(self.s.state()['phase'], 'adopting')
        self.adopt()

    def test_adoption_failure_can_restore_exact_legacy_tools_then_retry_without_deleting_candidates(self):
        self.adopt()
        adopted_id = self.s.identity(self.s.DATA / 'current')
        self.assertEqual(self.s.operate('restore-legacy')['status'], 'legacy-ready')
        self.assertEqual(self.s.identity(self.s.CANONICAL), self.config['source']['currentIdentity'])
        self.assertEqual(self.s.identity(self.s.DATA / 'current'), adopted_id)
        self.s.legacy_views(self.config, self.s.state(), self.b)
        self.adopt()
        self.assertEqual(self.s.identity(self.s.CANONICAL), adopted_id)

    def test_current_dangling_link_remains_forbidden_but_history_is_preserved(self):
        current = self.s.CANONICAL / 'dangling'
        current.symlink_to('missing-library')
        with self.assertRaisesRegex(self.b.Refused, 'tool_link_invalid'):
            self.s.operate('adopt')
        self.assertEqual(self.s.state()['copies'], {})
        current.unlink()
        previous = self.s.LEGACY_HISTORY / self.history_id / 'previous'
        link = previous / 'dangling'; link.symlink_to('missing-library')
        before = self.s.fingerprint(previous, self.b, historical=True)
        with self.assertRaisesRegex(self.b.Refused, 'tool_link_invalid'):
            self.b.verify_tool_tree(previous)
        self.adopt()
        target = self.s.DATA / 'history' / self.history_id / 'previous'
        self.assertEqual(os.readlink(target / 'dangling'), 'missing-library')
        self.assertFalse((target / 'missing-library').exists())
        self.assertEqual(self.s.fingerprint(target, self.b, historical=True), before)
        with self.assertRaisesRegex(self.b.Refused, 'tool_link_invalid'):
            self.b.verify_tool_tree(target)
        self.assertEqual((self.s.CONTROL / 'rotations' / self.history_id / 'journal.json').read_bytes(), self.original_journal)

    def test_historical_preservation_still_rejects_escape_absolute_writable_and_special(self):
        previous = self.s.LEGACY_HISTORY / self.history_id / 'previous'
        link = previous / 'bad'
        for value in ['/missing-absolute', '../outside-missing', 'sub/../../outside-missing']:
            link.symlink_to(value)
            with self.assertRaisesRegex(self.b.Refused, 'tool_link_invalid'):
                self.s.fingerprint(previous, self.b, historical=True)
            link.unlink()
        link.write_text('untrusted'); link.chmod(0o666)
        with self.assertRaisesRegex(self.b.Refused, 'tool_mode_invalid'):
            self.s.fingerprint(previous, self.b, historical=True)
        link.unlink()
        original_stat = Path.lstat
        def foreign_owner(path):
            info = original_stat(path)
            if path == previous / 'code.mjs':
                fields = list(info); fields[4] = 12345; return os.stat_result(fields)
            return info
        with patch.object(Path, 'lstat', foreign_owner):
            with self.assertRaisesRegex(self.b.Refused, 'tool_owner_invalid'):
                self.s.fingerprint(previous, self.b, historical=True)
        os.mkfifo(link)
        with self.assertRaisesRegex(self.b.Refused, 'tool_mode_invalid'):
            self.s.fingerprint(previous, self.b, historical=True)

    def test_historical_link_text_mutation_during_copy_is_rejected(self):
        previous = self.s.LEGACY_HISTORY / self.history_id / 'previous'
        (previous / 'dangling').symlink_to('missing-library')
        original = self.s.shutil.copytree
        def changed(origin, target, *args, **options):
            value = original(origin, target, *args, **options)
            if Path(origin) == previous:
                link = Path(target) / 'dangling'; link.unlink(); link.symlink_to('different-missing')
            return value
        with patch.object(self.s.shutil, 'copytree', side_effect=changed):
            with self.assertRaisesRegex(self.s.Refused, 'copy_changed'):
                self.s.operate('adopt')
        self.assertEqual(os.readlink(previous / 'dangling'), 'missing-library')
        self.assertEqual(self.s.identity(previous), self.config['source']['history'][self.history_id]['previousIdentity'])

    def test_all_dangling_histories_resume_same_legacy_ready_journal(self):
        # Match the incident shape: thirteen separate versions, not a special
        # case for the first failing history directory.
        for _ in range(12):
            name = str(uuid.uuid4()); entry = self.s.LEGACY_HISTORY / name
            entry.mkdir(mode=0o700); self.make_tree(entry / 'previous', self.profile('c'))
            raw = (json.dumps({'oldIdentity': self.s.identity(entry / 'previous'), 'status': 'accepted',
                              'direction': 'prepare', 'profileTarget': 'new'}) + '\n').encode()
            (entry / 'journal.json').write_bytes(raw); (entry / 'journal.json').chmod(0o600)
            self.config['source']['history'][name] = {'previousIdentity': self.s.identity(entry / 'previous'), 'journalSha256': self.s.digest(raw)}
        for name in self.config['source']['history']:
            previous = self.s.LEGACY_HISTORY / name / 'previous'
            for i in range(13): (previous / ('library-' + str(i))).symlink_to('missing-' + str(i))
        self.write_config()
        with patch.object(self.b, 'verify_historical_tool_tree', side_effect=self.b.Refused('simulated_old_strict_rejection')):
            with self.assertRaisesRegex(self.b.Refused, 'simulated_old_strict_rejection'):
                self.s.operate('adopt')
        state = self.s.state(); self.assertEqual(len(state['copies']), 1)
        copied = self.s.identity(self.s.DATA / 'current')
        self.assertEqual(self.s.operate('restore-legacy')['status'], 'legacy-ready')
        self.adopt()
        self.assertEqual(self.s.state()['configSha256'], state['configSha256'])
        self.assertEqual(self.s.identity(self.s.DATA / 'current'), copied)
        for name, expected in self.config['source']['history'].items():
            target = self.s.DATA / 'history' / name / 'previous'
            for i in range(13): self.assertEqual(os.readlink(target / ('library-' + str(i))), 'missing-' + str(i))
            raw = (self.s.CONTROL / 'rotations' / name / 'journal.json').read_bytes()
            self.assertEqual(self.s.digest(raw), expected['journalSha256'])
            self.assertEqual(json.loads(raw)['oldIdentity'], expected['previousIdentity'])
        self.adopt()
        self.assertEqual(self.s.identity(self.s.DATA / 'current'), copied)

    def test_prepare_failure_before_tree_move_can_reopen_only_last_ready_generation(self):
        self.adopt(); self.approval()
        with patch.object(self.b, 'image_identity', side_effect=RuntimeError('candidate unavailable')):
            with self.assertRaisesRegex(RuntimeError, 'candidate unavailable'): self.s.operate('prepare')
        self.assertEqual(self.s.state()['phase'], 'maintenance')
        self.assertTrue(self.s.operate('restore-ready')['lastReadyGenerationRestored'])
        self.s.operate('prepare')
        with self.assertRaises(FileNotFoundError): self.s.operate('restore-ready')
        self.s.operate('rollback'); self.s.views(self.s.state())

    def test_cancel_after_fence_retains_old_tools_and_controlled_ready_restore(self):
        self.adopt(); self.approval()
        original = self.s.identity(self.s.CANONICAL)
        def cancel(point):
            if point == 'maintenance': self.s.CANCELLED = True
        with self.assertRaisesRegex(self.s.Refused, 'cancelled'): self.s.operate('prepare', hook=cancel)
        self.assertEqual(self.s.identity(self.s.CANONICAL), original)
        self.s.CANCELLED = False
        self.s.operate('restore-ready'); self.s.views(self.s.state())

    def test_nested_or_stacked_real_mount_is_rejected_without_deleting_foreign_data(self):
        nested = self.s.CANONICAL / 'postgres/nested'; nested.mkdir()
        foreign = self.base / 'foreign'; foreign.mkdir(); (foreign / 'keep').write_text('keep')
        subprocess.run(['/usr/bin/mount', '--bind', str(foreign), str(nested)], check=True, capture_output=True)
        try:
            with self.assertRaisesRegex(self.s.Refused, 'nested_mount'): self.s.fingerprint(self.s.CANONICAL, self.b)
        finally:
            subprocess.run(['/usr/bin/umount', str(nested)], check=True, capture_output=True)
        nested.rmdir()
        self.adopt()
        subprocess.run(['/usr/bin/mount', '--bind', str(self.s.DATA / 'current'), str(self.s.CANONICAL)], check=True, capture_output=True)
        try:
            with self.assertRaisesRegex(self.s.Refused, 'stacked_mount'):
                self.s.rebind(self.s.CANONICAL, self.s.DATA / 'current', [self.s.identity(self.s.DATA / 'current')])
        finally:
            subprocess.run(['/usr/bin/umount', str(self.s.CANONICAL)], check=True, capture_output=True)
        self.assertEqual((foreign / 'keep').read_text(), 'keep')

    def test_real_rotation_profiles_bind_refresh_and_rollback(self):
        self.adopt(); self.approval()
        original = self.s.identity(self.s.CANONICAL)
        self.assertEqual(self.s.operate('prepare')['status'], 'prepared')
        self.assertEqual(self.s.state()['phase'], 'maintenance')
        self.assertEqual(self.s.identity(self.s.CANONICAL), original)
        self.assertFalse((self.s.DATA / 'current').exists())
        self.make_tree(self.s.DATA / 'current', self.new)
        self.assertEqual(self.s.operate('accept')['status'], 'accepted')
        self.assertEqual((self.s.CANONICAL / 'code.mjs').read_text(), self.new['revision'])
        self.assertEqual(self.s.operate('rollback')['status'], 'rolled-back')
        self.assertEqual(self.s.identity(self.s.CANONICAL), original)
        self.assertEqual(json.loads(self.b.PROFILE.read_bytes()), self.old)
        self.assertTrue((self.s.CONTROL / 'rotations' / self.approved['id'] / 'journal.json').exists())
        self.assertFalse((self.s.DATA / 'history' / self.approved['id'] / 'journal.json').exists())

    def test_legacy_direct_node_path_writes_to_large_disk_before_and_after_boot_restore(self):
        node = shutil.which('node')
        self.assertIsNotNone(node, 'project test requires Node')
        (self.s.CANONICAL / 'node/bin').mkdir(parents=True)
        shutil.copyfile(Path(node).resolve(), self.s.CANONICAL / 'node/bin/node')
        (self.s.CANONICAL / 'node/bin/node').chmod(0o755)
        (self.s.CANONICAL / 'app').mkdir()
        (self.s.CANONICAL / 'app/storage-backup.mjs').write_text(
            "import{writeFile,stat}from'node:fs/promises';const p=process.argv[2];"
            "await writeFile(p,'owned test');const s=await stat(p);console.log(JSON.stringify({dev:s.dev}));")
        self.adopt()
        for boot in [False, True]:
            with self.subTest(boot=boot):
                if boot:
                    for path in [self.s.CANONICAL, self.s.LEGACY_HISTORY]:
                        subprocess.run(['/usr/bin/umount', str(path)], check=True, capture_output=True)
                    self.assertTrue(self.s.operate('restore-views')['viewsRestored'])
                target = self.s.DATA / ('probe' if boot else 'stage') / 'legacy-direct-write'
                # Same direct fixed path used by the unchanged storage Host.
                result = subprocess.run([str(self.s.CANONICAL / 'node/bin/node'),
                    str(self.s.CANONICAL / 'app/storage-backup.mjs'), str(target)],
                    check=True, capture_output=True, text=True)
                self.assertEqual(json.loads(result.stdout)['dev'], self.s.DATA.stat().st_dev)
                self.assertEqual(target.read_text(), 'owned test')
                self.assertEqual(self.s.identity(self.s.CANONICAL), self.s.identity(self.s.DATA / 'current'))

    def test_instance_controller_lock_blocks_adopt_before_any_copy_or_control_write(self):
        fd = os.open(self.s.INSTANCE_LOCK, os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaises(BlockingIOError): self.s.operate('adopt')
            self.assertFalse(self.s.CONTROL.exists())
            self.assertFalse(self.s.DATA.exists())
        finally: os.close(fd)
        self.adopt()

    def test_boot_restores_only_the_committed_views_and_hash_refresh_keeps_source_policy(self):
        self.adopt()
        for path in [self.s.CANONICAL, self.s.LEGACY_HISTORY]:
            subprocess.run(['/usr/bin/umount', str(path)], check=True, capture_output=True)
        self.assertEqual(self.s.operate('restore-views')['status'], 'ready')
        self.s.views(self.s.state())
        self.config['consumers'][str(self.s.CONSUMERS[0])] = 'b' * 64; self.write_config()
        with self.assertRaisesRegex(self.s.Refused, 'state_binding'): self.s.operate('prepare')
        self.s.operate('refresh-consumers')
        self.assertEqual(self.s.state()['configSha256'], self.s.configuration()[1])
        self.config['diskUuid'] = str(uuid.uuid4()); self.write_config()
        with self.assertRaisesRegex(self.s.Refused, 'state_binding'): self.s.operate('refresh-consumers')

    def test_node_installer_real_atomic_publish_uses_physical_stage_and_retains_maintenance(self):
        self.adopt(); self.approval(); self.s.operate('prepare')
        calls = []
        def docker(argv, **kwargs):
            calls.append(argv)
            if argv[1] == 'cp':
                target = Path(argv[-1])
                self.assertTrue((self.s.DATA / 'stage') in target.parents)
                if argv[-2].endswith(':/app'):
                    target.mkdir(); (target / 'code.mjs').write_text(self.new['revision'])
                else: target.write_bytes(b'approved-node-fixture')
            return b''
        with patch.object(self.b, 'command', side_effect=docker), patch.object(self.b, 'stopped_container'), \
                patch.object(self.b, 'project_operator_tools'):
            result = self.s.operate('install-node')
        self.assertEqual(result['status'], 'node_app_installed')
        self.assertEqual(json.loads((self.s.DATA / 'current/installation.json').read_bytes())['revision'], self.new['revision'])
        self.assertEqual(self.s.state()['phase'], 'maintenance')
        self.assertEqual((self.s.CANONICAL / 'code.mjs').read_text(), self.old['revision'])
        with self.assertRaises(FileNotFoundError): self.s.operate('accept')
        self.assertEqual(self.s.state()['phase'], 'maintenance')

    def test_crash_after_each_rotation_step_keeps_admission_closed_then_resumes(self):
        self.adopt(); self.approval()
        def crash(point):
            if point == 'old-tree-moved': raise InterruptedError('crash')
        with self.assertRaises(InterruptedError): self.s.operate('prepare', hook=crash)
        self.assertEqual(self.s.state()['phase'], 'maintenance')
        self.s.operate('prepare'); self.make_tree(self.s.DATA / 'current', self.new)
        def crash_bind(point):
            if point == 'bind-refreshed': raise InterruptedError('crash')
        with self.assertRaises(InterruptedError): self.s.operate('accept', hook=crash_bind)
        self.assertEqual(self.s.state()['phase'], 'maintenance')
        self.s.operate('accept'); self.s.views(self.s.state())
        def crash_restore(point):
            if point == 'old-tree-restored': raise InterruptedError('crash')
        with self.assertRaises(InterruptedError): self.s.operate('rollback', hook=crash_restore)
        self.s.operate('rollback'); self.s.views(self.s.state())

    def test_rollback_directly_after_bind_refresh_crash_recognizes_the_candidate(self):
        self.adopt(); self.approval(); self.s.operate('prepare')
        original = self.s.state()['viewIdentities'][0]
        self.make_tree(self.s.DATA / 'current', self.new)
        candidate = self.s.identity(self.s.DATA / 'current')
        def crash(point):
            if point == 'bind-refreshed': raise InterruptedError('power loss')
        with self.assertRaises(InterruptedError): self.s.operate('accept', hook=crash)
        self.assertIn(candidate, self.s.state()['viewIdentities'])
        self.assertEqual(self.s.identity(self.s.CANONICAL), candidate)
        self.s.operate('rollback'); self.s.views(self.s.state())
        self.assertEqual(self.s.identity(self.s.CANONICAL), original)
        self.assertEqual(self.s.identity(self.s.DATA / 'history' / self.approved['id'] / 'replaced'), candidate)

    def test_disabled_missing_config_and_forged_shapes_fail_closed_after_adopt(self):
        self.adopt()
        self.s.CONFIG.unlink()
        with self.assertRaisesRegex(self.s.Refused, 'configuration_missing_after_adopt'): self.s.configuration()
        for value in [{'version': 1, 'enabled': False}, {'version': 1, 'enabled': 'true'}, {**self.config, 'root': '/opt'}]:
            self.s.CONFIG.write_text(json.dumps(value)); self.s.CONFIG.chmod(0o600)
            with self.assertRaises(self.s.Refused): self.s.configuration()

    def test_changed_ready_profile_or_receipt_is_rejected_before_boot_rebind(self):
        self.adopt()
        original = self.s.identity(self.s.CANONICAL)
        for path in [self.b.PROFILE, self.s.DATA / 'current/installation.json']:
            raw = path.read_bytes(); path.write_bytes(raw + b' ')
            with self.assertRaisesRegex(self.s.Refused, 'ready_generation_changed'): self.s.views(self.s.state())
            with self.assertRaisesRegex(self.s.Refused, 'ready_generation_changed'): self.s.operate('restore-views')
            self.assertEqual(self.s.identity(self.s.CANONICAL), original)
            path.write_bytes(raw)
        self.s.views(self.s.state())

    def test_default_absent_and_explicit_off_preserve_legacy(self):
        self.s.CONFIG.unlink(); self.assertEqual(self.s.configuration(), (None, None))
        self.s.CONFIG.write_text(json.dumps({'version': 1, 'enabled': False})); self.s.CONFIG.chmod(0o600)
        self.assertEqual(self.s.configuration(), (None, None))

    def test_cross_device_stage_refused_before_docker_or_candidate_writes(self):
        stage = Path('/dev/shm') / ('harbor-tools-' + str(uuid.uuid4()))
        stage.mkdir(); self.addCleanup(lambda: shutil.rmtree(stage))
        self.b.DESTINATION = self.base / 'new'; self.b.STAGE_ROOT = stage
        def checked(path): return os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        with patch.object(self.b, 'trusted_directory', checked), self.assertRaisesRegex(self.b.Refused, 'cross_device'):
            self.b.install(b'{}', self.old)
        self.assertEqual(list(stage.iterdir()), [])

    def test_actual_kernel_exdev_and_ebusy_leave_both_original_trees_intact(self):
        self.adopt()
        stage = self.s.DATA / 'stage/kernel-rename-check'; stage.mkdir(); (stage / 'keep').write_text('candidate')
        foreign = Path('/dev/shm') / ('harbor-tools-exdev-' + str(uuid.uuid4()))
        with self.assertRaises(OSError) as cross: self.r.rename(stage, foreign)
        self.assertEqual(cross.exception.errno, errno.EXDEV)
        with self.assertRaises(self.b.Refused) as busy: self.b.publish(stage, self.s.CANONICAL)
        self.assertEqual(busy.exception.__cause__.errno, errno.EBUSY)
        self.assertEqual((stage / 'keep').read_text(), 'candidate')
        self.s.views(self.s.state())

    def test_foreign_bind_and_nonempty_underlay_are_not_overwritten(self):
        self.adopt()
        foreign = self.base / 'foreign'; foreign.mkdir(); (foreign / 'keep').write_text('keep')
        subprocess.run(['/usr/bin/umount', str(self.s.CANONICAL)], check=True, capture_output=True)
        subprocess.run(['/usr/bin/mount', '--bind', str(foreign), str(self.s.CANONICAL)], check=True, capture_output=True)
        with self.assertRaisesRegex(self.s.Refused, 'foreign_mount'):
            self.s.rebind(self.s.CANONICAL, self.s.DATA / 'current', [self.s.identity(self.s.DATA / 'current')])
        self.assertEqual((self.s.CANONICAL / 'keep').read_text(), 'keep')

    def test_ready_postgres_child_bind_blocks_launch_and_boot_without_touching_it(self):
        self.adopt()
        foreign = self.base / 'foreign-pg'; foreign.mkdir(); (foreign / 'keep').write_text('keep')
        target = self.s.CANONICAL / 'postgres'
        subprocess.run(['/usr/bin/mount', '--bind', str(foreign), str(target)], check=True, capture_output=True)
        try:
            with self.assertRaisesRegex(self.s.Refused, 'nested_mount'): self.s.views(self.s.state())
            with self.assertRaisesRegex(self.s.Refused, 'nested_mount'): self.s.operate('restore-views')
            with self.assertRaisesRegex(self.s.Refused, 'nested_mount'):
                self.s.launch([str(self.s.CANONICAL / 'node/bin/node')])
            self.assertEqual((target / 'keep').read_text(), 'keep')
            self.assertTrue(self.s.mounted(target))
        finally:
            subprocess.run(['/usr/bin/umount', str(target)], check=True, capture_output=True)
        self.s.views(self.s.state())

    def test_legacy_ready_postgres_child_bind_is_rejected_without_touching_it(self):
        self.adopt(); self.s.operate('restore-legacy')
        foreign = self.base / 'foreign-legacy-pg'; foreign.mkdir(); (foreign / 'keep').write_text('keep')
        target = self.s.CANONICAL / 'postgres'
        subprocess.run(['/usr/bin/mount', '--bind', str(foreign), str(target)], check=True, capture_output=True)
        try:
            with self.assertRaisesRegex(self.s.Refused, 'nested_mount'):
                self.s.legacy_views(self.config, self.s.state(), self.b)
            with self.assertRaisesRegex(self.s.Refused, 'nested_mount'):
                self.s.launch([str(self.s.CANONICAL / 'node/bin/node')])
            self.assertTrue(self.s.mounted(target)); self.assertEqual((target / 'keep').read_text(), 'keep')
        finally:
            subprocess.run(['/usr/bin/umount', str(target)], check=True, capture_output=True)
        self.s.legacy_views(self.config, self.s.state(), self.b)

    def test_missing_launcher_legacy_configuration_matrix_through_all_five_real_entrypoints(self):
        script = self.base / 'legacy-matrix.py'
        script.write_text('''import importlib.util,json,os,stat,sys
from pathlib import Path
from unittest.mock import patch
repo=Path(sys.argv[1]);root=Path(sys.argv[2]);modules=[]
for name,relative in [('controller','ci/gateway-entry-controller.py'),('wrapper','ci/deploy-wrapper.py'),('local','ci/local-assurance-deploy.py'),('installer','ci/storage-recovery/install-tools.py'),('receiver','ci/storage-recovery/periodic-receive.py')]:
 spec=importlib.util.spec_from_file_location('matrix_'+name,repo/relative);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);modules.append(module)
installer_source=(repo/'ci/storage-recovery/install-tools.py').read_text()
root.mkdir(mode=0o755)
for value in ['etc','var/lib/harbor-storage-tools-control','usr/local/lib/harbor/storage-recovery','opt/harbor-storage-tools/node/bin','opt/harbor-storage-tools/app/ci/storage-recovery']:
 (root/value).mkdir(parents=True,exist_ok=True)
(root/'var/lib/harbor-storage-tools-control').chmod(0o700)
node=root/'opt/harbor-storage-tools/node/bin/node';node.write_bytes(b'approved executable fixture');node.chmod(0o755)
(root/'opt/harbor-storage-tools/app/storage-periodic-transfer.mjs').write_text('export{}')
(root/'opt/harbor-storage-tools/app/ci/storage-recovery/install-tools.py').write_text(installer_source)
os.chroot(root);os.chdir('/')
config=Path('/etc/harbor-storage-tools-paths.json');state=Path('/var/lib/harbor-storage-tools-control/state.json')
args=['/opt/harbor-storage-tools/node/bin/node','/original/entry.mjs','original action']
closed={'version':1,'enabled':False}
cases=[('absent',None,None,True),('off',closed,None,True),('off-padded',closed,'padding',True),('enabled',{'version':1,'enabled':True},None,False),('malformed','broken',None,False),('string-flag',{'version':1,'enabled':'false'},None,False),('numeric-flag',{'version':1,'enabled':0},None,False),('boolean-version',{'version':True,'enabled':False},None,False),('unknown-field',dict(closed,root='/opt'),None,False),('insecure-mode',closed,'mode',False),('hardlink',closed,'hardlink',False),('config-link',closed,'config-link',False),('state',closed,'state',False),('state-no-config',None,'state',False),('state-link',closed,'state-link',False),('state-parent-link',closed,'state-parent-link',False),('state-parent-writable',closed,'state-parent-writable',False)]
for label,value,special,expected in cases:
 if state.parent.is_symlink():state.parent.unlink();state.parent.mkdir(mode=0o700)
 state.parent.chmod(0o700)
 for path in [config,state,Path('/etc/config-link-target'),Path('/etc/config-hardlink')]:path.unlink(missing_ok=True)
 if value is not None:
  config.write_text(value if isinstance(value,str) else json.dumps(value));config.chmod(0o600)
 if special=='padding':config.write_text(config.read_text()+' '*90000)
 if special=='mode':config.chmod(0o644)
 if special=='hardlink':os.link(config,'/etc/config-hardlink')
 if special=='config-link':config.rename('/etc/config-link-target');config.symlink_to('/etc/config-link-target')
 if special=='state':state.write_text('{}')
 if special=='state-link':state.symlink_to('/missing-state')
 if special=='state-parent-link':state.parent.rmdir();state.parent.symlink_to('/etc',target_is_directory=True)
 if special=='state-parent-writable':state.parent.chmod(0o777)
 for module in modules:
  assert module.legacy_tools_mode() is expected,(label,module.__name__,'guard')
 for module in modules[:3]:
  try:
   actual=module.tools_argv(args)
  except Exception:
   assert not expected,(label,module.__name__,'rejected legal legacy')
  else:
   assert expected and actual is args,(label,module.__name__,'unexpected routing')
   observed=[]
   def original_run(command,**options):
    observed.append((command,options));return 'original outcome'
   with patch.object(module.subprocess,'run',side_effect=original_run):
    assert module.tools_run(args,input='original input',capture_output=True,text=True,timeout=37)=='original outcome'
   assert observed==[(args,{'input':'original input','capture_output':True,'text':True,'timeout':37})]
 try:actual=modules[3].managed_entry('install-node')
 except Exception:assert not expected,(label,'installer rejected legal legacy')
 else:assert expected and actual is None,(label,'installer unsafe fallback')
 executions=[]
 with patch.object(modules[4].os,'execve',side_effect=lambda *values:executions.append(values)):
  try:modules[4].receive()
  except Exception:assert not expected,(label,'receiver rejected legal legacy')
  else:
   assert expected and executions==[('/opt/harbor-storage-tools/node/bin/node',['/opt/harbor-storage-tools/node/bin/node','/opt/harbor-storage-tools/app/storage-periodic-transfer.mjs','receive'],modules[4].ENVIRONMENT)],(label,'receiver unsafe fallback')
print(json.dumps({'cases':len(cases),'entrypoints':len(modules),'result':'all combinations verified'}))
''')
        result = subprocess.run([sys.executable, '-B', str(script), str(ROOT), str(self.base / 'legacy-root')],
                                capture_output=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        self.assertEqual(json.loads(result.stdout), {'cases': 17, 'entrypoints': 5, 'result': 'all combinations verified'})

    def test_shared_lease_blocks_actual_other_process_exclusive_lock(self):
        with self.s.lease(False):
            program = 'import fcntl,os,sys;f=os.open(sys.argv[1],os.O_RDWR);fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)'
            result = subprocess.run([sys.executable, '-c', program, str(self.s.CONTROL / 'lease')], capture_output=True)
            self.assertNotEqual(result.returncode, 0)
        with self.s.lease(True): pass

    def test_abandoned_supervisor_is_a_durable_blocker_even_without_a_lock_holder(self):
        with self.s.lease(True):
            self.s.mkdir(self.s.CONTROL / 'active')
            self.s.save(self.s.CONTROL / 'active/orphan.json', {'version': 1, 'supervisorPid': 99999999})
        with self.assertRaisesRegex(self.s.Refused, 'abandoned_launch'):
            self.s.operate('adopt')
        self.assertEqual(self.s.identity(self.s.CANONICAL), self.config['source']['currentIdentity'])

    def test_exec_failure_does_not_leave_an_abandoned_launch(self):
        self.s.CONFIG.unlink()
        with self.assertRaises(FileNotFoundError):
            self.s.launch([str(self.s.CANONICAL / 'node/bin/node')])
        self.assertEqual(list((self.s.CONTROL / 'active').iterdir()), [])
        with self.s.lease(True): self.s.no_abandoned_launches()

    def test_real_launch_waits_for_orphan_descendant_after_direct_child_exits(self):
        self.s.CONFIG.unlink()
        node = self.s.CANONICAL / 'node/bin/node'; node.parent.mkdir(parents=True)
        shutil.copyfile(Path(sys.executable).resolve(), node); node.chmod(0o755)
        ready = self.base / 'ready'; release = self.base / 'release'
        child = "import os,time,sys;pid=os.fork();\nif pid:sys.exit(0)\n" + \
                "os.closerange(3,256);open(sys.argv[1],'w').write(str(os.getpid()));deadline=time.monotonic()+8\n" + \
                "while not os.path.exists(sys.argv[2]) and time.monotonic()<deadline:time.sleep(.01)\n"
        helper = self.base / 'launch.py'
        helper.write_text("import importlib.util,os,sys\nfrom pathlib import Path\n" +
                          "p=Path(sys.argv[1]);spec=importlib.util.spec_from_file_location('store',sys.argv[2]);s=importlib.util.module_from_spec(spec);spec.loader.exec_module(s)\n" +
                          "s.CONTROL=p/'control';s.CONFIG=p/'absent.json';s.CANONICAL=p/'canonical';s.directory=lambda path:os.open(path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)\n" +
                          "program=sys.argv[3];s.__file__=str(s.HOST/'storage-recovery/tools-storage.py');sys.argv=['tools-storage.py','run','--',str(s.CANONICAL/'node/bin/node'),'-c',program,str(p/'ready'),str(p/'release')];raise SystemExit(s.main())\n")
        process = subprocess.Popen([sys.executable, '-B', str(helper), str(self.base), str(SCRIPTS / 'tools-storage.py'), child],
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            deadline = time.monotonic() + 5
            while not ready.exists() and process.poll() is None and time.monotonic() < deadline: time.sleep(.01)
            self.assertTrue(ready.exists(), 'descendant failed to start')
            self.assertIsNone(process.poll())
            self.assertTrue(any((self.s.CONTROL / 'active').iterdir()))
            with self.assertRaises(BlockingIOError):
                with self.s.lease(True): pass
            release.touch()
            stdout, stderr = process.communicate(timeout=5)
            self.assertEqual(process.returncode, 0, stderr.decode())
            self.assertEqual(list((self.s.CONTROL / 'active').iterdir()), [])
            with self.s.lease(True): pass
        finally:
            release.touch()
            if process.poll() is None: process.communicate(timeout=5)

    def test_real_launcher_preserves_signalled_unknown_outcomes_and_positive_exit_codes(self):
        self.s.CONFIG.unlink()
        node = self.s.CANONICAL / 'node/bin/node'; node.parent.mkdir(parents=True)
        shutil.copyfile(Path(sys.executable).resolve(), node); node.chmod(0o755)
        helper = self.base / 'signal-launch.py'
        helper.write_text("import importlib.util,os,sys\nfrom pathlib import Path\n" +
                          "p=Path(sys.argv[1]);spec=importlib.util.spec_from_file_location('store',sys.argv[2]);s=importlib.util.module_from_spec(spec);spec.loader.exec_module(s)\n" +
                          "s.CONTROL=p/'control';s.CONFIG=p/'absent.json';s.CANONICAL=p/'canonical';s.directory=lambda path:os.open(path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)\n" +
                          "program=sys.argv[3];s.__file__=str(s.HOST/'storage-recovery/tools-storage.py');sys.argv=['tools-storage.py','run','--',str(s.CANONICAL/'node/bin/node'),'-c',program];raise SystemExit(s.main())\n")
        for program, expected in [('import os,signal;os.kill(os.getpid(),signal.SIGTERM)', -signal.SIGTERM),
                                  ('import os,signal;os.kill(os.getpid(),signal.SIGKILL)', -signal.SIGKILL),
                                  ('raise SystemExit(143)', 143)]:
            result = subprocess.run([sys.executable, '-B', str(helper), str(self.base),
                                     str(SCRIPTS / 'tools-storage.py'), program], capture_output=True, timeout=5)
            self.assertEqual(result.returncode, expected, result.stderr.decode())
            self.assertEqual(list((self.s.CONTROL / 'active').iterdir()), [])
            with self.s.lease(True): self.s.no_abandoned_launches()

    def test_real_caller_timeout_cancels_node_and_reaps_descendants_before_raising(self):
        self.s.CONFIG.unlink()
        node = self.s.CANONICAL / 'node/bin/node'; node.parent.mkdir(parents=True)
        shutil.copyfile(Path(sys.executable).resolve(), node); node.chmod(0o755)
        ready = self.base / 'ready'; cancelled = self.base / 'cancelled'; finished = self.base / 'descendant-finished'
        template = "import os,signal,sys,time\nfrom pathlib import Path\np=Path(sys.argv[1]);deadline=time.monotonic()+10;owner=os.getpid();detach=DETACH\n" + \
                   "signal.signal(signal.SIGTERM,lambda *args:(p/'cancelled').touch());pid=os.fork()\n" + \
                   "if pid:\n if detach:sys.exit(0)\n (p/'ready').touch()\n while not (p/'cancelled').exists() and time.monotonic()<deadline:time.sleep(.01)\n sys.exit(0)\n" + \
                   "os.closerange(3,256)\nif detach:\n while os.getppid()==owner and time.monotonic()<deadline:time.sleep(.01)\n (p/'ready').touch()\n" + \
                   "while not (p/'cancelled').exists() and time.monotonic()<deadline:time.sleep(.01)\n(p/'descendant-finished').touch()\n"
        helper = self.base / 'timeout-launch.py'
        helper.write_text("import importlib.util,os,sys\nfrom pathlib import Path\n" +
                          "p=Path(sys.argv[1]);spec=importlib.util.spec_from_file_location('store',sys.argv[2]);s=importlib.util.module_from_spec(spec);spec.loader.exec_module(s)\n" +
                          "s.CONTROL=p/'control';s.CONFIG=p/'absent.json';s.CANONICAL=p/'canonical';s.directory=lambda path:os.open(path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)\n" +
                          "program=sys.argv[3];s.__file__=str(s.HOST/'storage-recovery/tools-storage.py');sys.argv=['tools-storage.py','run','--',str(s.CANONICAL/'node/bin/node'),'-c',program,str(p)];raise SystemExit(s.main())\n")
        for detached in [False, True]:
            with self.subTest(direct_node_already_exited=detached):
                for path in [ready, cancelled, finished]: path.unlink(missing_ok=True)
                program = template.replace('DETACH', str(detached))
                argv = [sys.executable, '-B', str(helper), str(self.base), str(SCRIPTS / 'tools-storage.py'), program]
                try:
                    with self.assertRaises(subprocess.TimeoutExpired) as expired:
                        self.s.run_with_cancellation(argv, capture_output=True, timeout=2)
                    self.assertEqual(expired.exception.timeout, 2)
                    self.assertTrue(ready.exists(), 'tool/owned orphan must be ready before the timeout')
                    self.assertTrue(cancelled.exists(), 'timeout must reach Node or its pinned adopted child')
                    self.assertTrue(finished.exists(), 'supervisor must wait for its adopted descendant')
                    self.assertEqual(list((self.s.CONTROL / 'active').iterdir()), [])
                    with self.s.lease(True): self.s.no_abandoned_launches()
                finally:
                    cancelled.touch()


if __name__ == '__main__': unittest.main()
