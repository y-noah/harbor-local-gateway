import importlib.util
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from contextlib import ExitStack
from unittest.mock import patch

from test_deploy_image_stage import fixture, s, CONFIG as TRANSPORT

spec = importlib.util.spec_from_file_location('stage_retention', Path(__file__).parents[1] / 'ci/prune-image-stage.py')
m = importlib.util.module_from_spec(spec);spec.loader.exec_module(m)


class ImageStageRetentionTests(unittest.TestCase):
    def fixture(self, directory, stack):
        root = Path(directory);stages = root / 'stages';stages.mkdir(mode=0o700)
        paths = {name: root / (name + '.json') for name in ['config', 'deploy', 'active']}
        config = {'enabled': True, 'keepRevisions': 3, 'pinnedRevisions': [], 'pinnedStageIds': []}
        for key, value in [('config', config), ('deploy', {**TRANSPORT, 'image_staging_enabled': False}), ('active', {})]:
            paths[key].write_bytes(m.body(value));paths[key].chmod(0o600)
        for name, value in [('ROOT', stages), ('CONFIG', paths['config']), ('DEPLOY_CONFIG', paths['deploy']), ('RELEASES', root / 'releases'), ('ROTATIONS', root / 'rotations'), ('FIXED_REFERENCES', [paths['active']])]:
            stack.enter_context(patch.object(m, name, value))
        # All tested descendants retain the real ownership/mode/type checks;
        # only the fixture's unrelated /tmp ancestors replace production /var/lib.
        def trusted(path, directory=False):
            path = Path(path)
            self.assertTrue(path == root or root in path.parents)
            current = path
            while current != root:
                info = current.lstat();is_dir = directory if current == path else True
                m.need((__import__('stat').S_ISDIR(info.st_mode) if is_dir else __import__('stat').S_ISREG(info.st_mode)) and info.st_uid == os.getuid() and not info.st_mode & 0o022, 'path_trust')
                if not is_dir:m.need(info.st_nlink == 1, 'file_links')
                current = current.parent
            return path.lstat()
        stack.enter_context(patch.object(m, 'trusted', side_effect=trusted))
        stack.enter_context(patch.object(m, 'require_root'))
        stack.enter_context(patch.object(m, 'image_module', return_value=s))
        stack.enter_context(patch.object(m, 'docker_images', return_value=[]))
        lock_paths = []
        for index in range(4):
            p = root / ('lock-' + str(index));p.touch(mode=0o600);lock_paths.append(p)
        stack.enter_context(patch.object(m, 'LOCKS', lock_paths))
        return root, stages, paths, config

    def add(self, root, stages, revision, sequence, role='gateway'):
        source = root / ('input-' + revision + '-' + role);source.mkdir()
        request, archive, _ = fixture(source, revision=revision, role=role)
        value = s.identity(request, TRANSPORT);directory = stages / s.stage_id(value);directory.mkdir(mode=0o700)
        (directory / 'image.oci.tar').write_bytes(archive.read_bytes());(directory / 'image.oci.tar').chmod(0o600)
        (directory / 'empty-docker-config').mkdir(mode=0o700)
        for name in ['load.stdout', 'load.stderr']:
            (directory / name).write_bytes(b'');(directory / name).chmod(0o600)
        s.save(directory / 'receipt.json', s.receipt(directory, value, 'complete', loadCompleted=True, loadClientExitCode=0, nativeImageImported=True, allConfigAndLayersVerified=True, imageId=value['configDigest']))
        os.utime(directory / 'receipt.json', ns=(sequence, sequence))
        return directory, value

    def test_default_and_disabled_do_not_read_runtime_or_create_state(self):
        with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
            root, stages, paths, config = self.fixture(directory, stack)
            for missing in [True, False]:
                if missing:paths['config'].unlink()
                else:
                    paths['config'].write_bytes(m.body({**config, 'enabled': False}));paths['config'].chmod(0o600)
                with patch.object(m, 'locks') as locks, patch.object(m, 'references') as refs:
                    self.assertEqual(m.run(), {'enabled': False, 'applied': False});locks.assert_not_called();refs.assert_not_called()
                self.assertFalse((stages / '.retention').exists())

    def test_real_oci_group_retention_pins_and_current_image_reference(self):
        with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
            root, stages, paths, config = self.fixture(directory, stack);rows = {}
            for index, letter in enumerate('abcdef', 1):
                rows[letter] = self.add(root, stages, letter * 40, index)
            infra, _ = self.add(root, stages, 'f' * 40, 7, 'postgres-infrastructure')
            paths['config'].write_bytes(m.body({**config, 'pinnedRevisions': ['b' * 40]}))
            paths['active'].write_bytes(m.body({'image': rows['c'][1]['image']}))
            result = m.run();self.assertFalse(result['applied'])
            self.assertEqual([r['stageId'] for r in result['plan']['candidates']], [rows['a'][0].name])
            self.assertTrue(infra.exists());self.assertTrue(all(path.exists() for path, _ in rows.values()))
            applied = m.run('apply', result['planSha256']);self.assertEqual(applied['removedStages'], 1)
            self.assertFalse(rows['a'][0].exists());self.assertTrue(all(rows[k][0].exists() for k in 'bcdef'));self.assertTrue(infra.exists())
            self.assertFalse(applied['dockerImagesRemoved']);self.assertFalse(applied['businessContainersTouched'])

    def test_corrupt_recent_archive_and_unknown_files_never_displace_valid_three(self):
        with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
            root, stages, _, config = self.fixture(directory, stack);rows = []
            for index, letter in enumerate('abcdef', 1):rows.append(self.add(root, stages, letter * 40, index)[0])
            (rows[-1] / 'image.oci.tar').write_bytes(b'corrupt')
            (rows[-2] / 'unknown-file').write_text('preserve')
            result = m.run();self.assertEqual(result['plan']['retainedRevisions'], [x * 40 for x in 'bcd'])
            self.assertEqual(len(result['plan']['candidates']), 1)
            self.assertEqual(len([r for r in result['plan']['preserved'] if r['reason'] == 'unknown_or_incomplete']), 2)
            m.run('apply', result['planSha256']);self.assertTrue(rows[-1].exists());self.assertTrue(rows[-2].exists())

    def test_reference_and_pin_changes_reject_old_plan_before_moving_any_stage(self):
        for change in ['reference', 'pin']:
            with self.subTest(change=change), tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
                root, stages, paths, config = self.fixture(directory, stack)
                rows = [self.add(root, stages, letter * 40, index) for index, letter in enumerate('abcd', 1)]
                result = m.run()
                if change == 'reference':paths['active'].write_bytes(m.body({'candidate': {'imageId': rows[0][1]['configDigest']}}))
                else:paths['config'].write_bytes(m.body({**config, 'pinnedStageIds': [rows[0][0].name]}))
                with self.assertRaisesRegex(ValueError, 'plan_changed'):m.run('apply', result['planSha256'])
                self.assertTrue(rows[0][0].exists());self.assertFalse((stages / '.retention' / 'active.json').exists())

    def test_staging_enabled_or_held_original_lock_prevents_apply(self):
        with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
            root, stages, paths, _ = self.fixture(directory, stack)
            for index, letter in enumerate('abcd', 1):self.add(root, stages, letter * 40, index)
            paths['deploy'].write_bytes(m.body(TRANSPORT));result = m.run()
            with self.assertRaisesRegex(ValueError, 'staging_must_be_disabled'):m.run('apply', result['planSha256'])
            # A separate open file description conflicts even within this process.
            with m.LOCKS[0].open('r+b') as lock:
                m.fcntl.flock(lock, m.fcntl.LOCK_EX | m.fcntl.LOCK_NB)
                with self.assertRaises(BlockingIOError):m.run()

    def test_interrupted_move_and_partial_unlink_resume_only_original_plan(self):
        for phase in ['move-intent', 'moved', 'unlinked']:
            with self.subTest(phase=phase), tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
                root, stages, _, c = self.fixture(directory, stack)
                first = None
                for index, letter in enumerate('abcd', 1):
                    row = self.add(root, stages, letter * 40, index)
                    if first is None:first = row[0]
                planned = m.run();calls = []
                def stop(current):
                    calls.append(current)
                    if current == phase:raise RuntimeError('simulated interruption')
                with m.locks(), self.assertRaisesRegex(RuntimeError, 'simulated interruption'):
                    m.apply(c, planned['planSha256'], hook=stop)
                with self.assertRaisesRegex(ValueError, 'unfinished_plan'):m.run()
                restored = m.run('apply', planned['planSha256']);self.assertTrue(restored['applied']);self.assertFalse(first.exists())
                self.assertEqual(m.run('apply', planned['planSha256']), restored)

    def test_quarantine_substitution_and_references_changed_after_interrupt_preserve_remaining_files(self):
        for change in ['reference', 'replacement']:
            with self.subTest(change=change), tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
                root, stages, paths, c = self.fixture(directory, stack)
                rows = [self.add(root, stages, letter * 40, index) for index, letter in enumerate('abcd', 1)]
                planned = m.run()
                def stop(phase):
                    if phase == 'moved':raise RuntimeError('interrupted')
                with m.locks(), self.assertRaises(RuntimeError):m.apply(c, planned['planSha256'], hook=stop)
                q = stages / '.retention' / 'quarantine' / planned['planSha256'] / rows[0][0].name
                if change == 'reference':paths['active'].write_bytes(m.body({'image': rows[0][1]['image']}))
                else:
                    before = q / 'load.stdout';before.rename(q / 'unknown.stdout');before.write_text('replacement');before.chmod(0o600)
                with self.assertRaises(ValueError):m.run('apply', planned['planSha256'])
                self.assertTrue((q / 'image.oci.tar').exists())

    def test_fixed_release_rotation_and_container_references_are_protected(self):
        import base64
        with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
            root, stages, paths, _ = self.fixture(directory, stack)
            rows = [self.add(root, stages, letter * 40, index) for index, letter in enumerate('abcdef', 1)]
            m.RELEASES.mkdir(mode=0o700);release = m.RELEASES / '11111111-1111-1111-1111-111111111111';release.mkdir(mode=0o700)
            (release / 'release.json').write_bytes(m.body({'contract': 'harbor-postgres-runtime-upgrade-v1', 'phase': 'stop-unknown', 'ticket': {'to': {'image': rows[0][1]['image']}}}));(release / 'release.json').chmod(0o600)
            m.ROTATIONS.mkdir(mode=0o700);rotation = m.ROTATIONS / '22222222-2222-2222-2222-222222222222';rotation.mkdir(mode=0o700)
            encoded = base64.b64encode(m.body({'businessImage': rows[1][1]['image']})).decode()
            (rotation / 'journal.json').write_bytes(m.body({'version': 1, 'oldProfile': encoded, 'newProfile': encoded}));(rotation / 'journal.json').chmod(0o600)
            with patch.object(m, 'docker_images', return_value=[['c' * 64, rows[2][1]['configDigest'], rows[2][1]['image']]]):
                result = m.run();self.assertEqual(result['plan']['candidates'], [])
                self.assertEqual(len([r for r in result['plan']['preserved'] if r['reason'] == 'referenced']), 3)

    def test_forged_receipt_symlink_and_nonroot_cli_do_not_delete(self):
        with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
            root, stages, _, _ = self.fixture(directory, stack)
            for index, letter in enumerate('abcd', 1):self.add(root, stages, letter * 40, index)
            linked = stages / ('f' * 64);linked.symlink_to(root, target_is_directory=True)
            result = m.run();self.assertIn({'stageId': linked.name, 'reason': 'unknown_or_incomplete'}, result['plan']['preserved'])
            self.assertTrue(linked.is_symlink())
        if os.geteuid() != 0:
            # Restore the real guard outside the fixture, with no filesystem I/O.
            with self.assertRaisesRegex(ValueError, 'root_required'):m.require_root()

    def test_pin_or_container_reference_to_infrastructure_keeps_its_whole_revision(self):
        for mode in ['pin', 'container']:
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
                root, stages, paths, c = self.fixture(directory, stack)
                for index, letter in enumerate('abcd', 1):self.add(root, stages, letter * 40, index)
                infra, value = self.add(root, stages, 'a' * 40, 5, 'postgres-infrastructure')
                if mode == 'pin':paths['config'].write_bytes(m.body({**c, 'pinnedStageIds': [infra.name]}))
                else:stack.enter_context(patch.object(m, 'docker_images', return_value=[['c' * 64, value['configDigest'], value['image']]]))
                result = m.run();self.assertEqual(result['plan']['candidates'], [])

    def test_forged_completion_or_archive_replacement_cannot_become_a_deletion_candidate(self):
        with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
            root, stages, _, _ = self.fixture(directory, stack)
            rows = [self.add(root, stages, letter * 40, index) for index, letter in enumerate('abcde', 1)]
            receipt_path = rows[0][0] / 'receipt.json';receipt = json.loads(receipt_path.read_bytes());receipt['loadClientExitCode'] = False;receipt_path.write_bytes(m.body(receipt))
            planned = m.run();self.assertEqual([r['stageId'] for r in planned['plan']['candidates']], [rows[1][0].name])
            path = rows[1][0] / 'image.oci.tar';before = path.read_bytes();path.write_bytes(before[:-1] + bytes([before[-1] ^ 1]))
            with self.assertRaisesRegex(ValueError, 'plan_changed'):m.run('apply', planned['planSha256'])
            self.assertTrue(rows[0][0].exists());self.assertTrue(rows[1][0].exists())

    def test_unreadable_stage_pin_blocks_plan_instead_of_deleting_its_valid_group_member(self):
        for corrupt in ['extra', 'archive', 'absent']:
            with self.subTest(corrupt=corrupt), tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
                root, stages, paths, c = self.fixture(directory, stack)
                rows = [self.add(root, stages, letter * 40, index) for index, letter in enumerate('abcd', 1)]
                infra, _ = self.add(root, stages, 'a' * 40, 5, 'postgres-infrastructure')
                pin = infra.name
                if corrupt == 'extra':(infra / 'unknown').write_text('preserve')
                elif corrupt == 'archive':(infra / 'image.oci.tar').write_text('corrupt')
                else:pin = 'f' * 64
                paths['config'].write_bytes(m.body({**c, 'pinnedStageIds': [pin]}))
                with self.assertRaisesRegex(ValueError, 'pin_not_authenticated'):m.run()
                self.assertTrue(rows[0][0].exists());self.assertFalse((stages / '.retention').exists())

    def test_remote_docker_environment_cannot_hide_a_real_local_container_reference(self):
        original = m.docker_images
        with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
            root, stages, _, _ = self.fixture(directory, stack)
            rows = [self.add(root, stages, letter * 40, index) for index, letter in enumerate('abcd', 1)]
            calls = []
            def command(args, **kwargs):
                calls.append(args)
                self.assertEqual(args[:3], ['/usr/bin/docker', '--host', 'unix:///run/docker.sock'])
                self.assertNotIn('DOCKER_HOST', kwargs['env']);self.assertNotIn('DOCKER_CONTEXT', kwargs['env'])
                self.assertEqual(kwargs['env']['DOCKER_CONFIG'], '/nonexistent')
                raw = ('c' * 64 + '\n').encode() if args[3] == 'ps' else json.dumps([{'Id': 'c' * 64, 'Image': rows[0][1]['configDigest'], 'Config': {'Image': rows[0][1]['image']}}]).encode()
                return SimpleNamespace(returncode=0, stdout=raw)
            with patch.dict(os.environ, {'DOCKER_HOST': 'tcp://remote.invalid:2375', 'DOCKER_CONTEXT': 'remote'}), patch.object(m, 'docker_socket_identity', return_value=[1, 2, 3]), patch.object(m.subprocess, 'run', side_effect=command), patch.object(m, 'docker_images', side_effect=original):
                result = m.run();self.assertEqual(result['plan']['candidates'], []);self.assertEqual(len(calls), 2)

    def test_reference_protection_survives_damage_to_the_referenced_infrastructure_stage(self):
        for damage, reference in [('extra', 'tag'), ('archive', 'digest'), ('receipt', 'publisher')]:
            with self.subTest(damage=damage), tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
                root, stages, _, _ = self.fixture(directory, stack)
                rows = [self.add(root, stages, letter * 40, index) for index, letter in enumerate('abcd', 1)]
                infra, value = self.add(root, stages, 'a' * 40, 5, 'postgres-infrastructure')
                if damage == 'extra':(infra / 'unknown').write_text('preserve')
                elif damage == 'archive':(infra / 'image.oci.tar').write_text('corrupt')
                else:(infra / 'receipt.json').write_text('[]')
                image = value['image'] if reference == 'tag' else value['image'].rsplit(':', 1)[0] + '@' + value['manifestDigest']
                labels = {} if reference != 'publisher' else {'com.harbor.publisher-business-image': rows[0][1]['image'].rsplit(':', 1)[0] + '@' + rows[0][1]['manifestDigest']}
                with patch.object(m, 'docker_images', return_value=[['c' * 64, value['configDigest'], image, labels]]):
                    planned = m.run();self.assertEqual(planned['plan']['candidates'], [])
                self.assertTrue(rows[0][0].exists());self.assertTrue(infra.exists())

    def test_nonobject_receipts_are_preserved_and_do_not_displace_or_block_valid_versions(self):
        for invalid in [[], None, 'unexpected']:
            with self.subTest(invalid=invalid), tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
                root, stages, _, _ = self.fixture(directory, stack)
                rows = [self.add(root, stages, letter * 40, index) for index, letter in enumerate('abcde', 1)]
                (rows[-1][0] / 'receipt.json').write_bytes(m.body(invalid))
                planned = m.run();self.assertEqual(planned['plan']['retainedRevisions'], [x * 40 for x in 'bcd'])
                self.assertEqual([r['stageId'] for r in planned['plan']['candidates']], [rows[0][0].name])
                m.run('apply', planned['planSha256']);self.assertTrue(rows[-1][0].exists())

    def test_no_replace_move_preserves_a_foreign_empty_quarantine_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory);source, target = root / 'source', root / 'target'
            source.mkdir(mode=0o700);target.mkdir(mode=0o700);before = target.stat().st_ino
            with self.assertRaises(FileExistsError):m.rename(source, target)
            self.assertTrue(source.exists());self.assertEqual(target.stat().st_ino, before)

    def test_both_native_image_id_shapes_count_as_complete_and_allow_pins(self):
        for kind in ['configDigest', 'manifestDigest']:
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
                root, stages, paths, c = self.fixture(directory, stack)
                rows = [self.add(root, stages, letter * 40, index) for index, letter in enumerate('abcde', 1)]
                for d, value in rows:
                    p = d / 'receipt.json';r = json.loads(p.read_bytes());r['imageId'] = value[kind];p.write_bytes(m.body(r))
                paths['config'].write_bytes(m.body({**c, 'pinnedStageIds': [rows[0][0].name]}))
                planned = m.run();self.assertEqual([r['stageId'] for r in planned['plan']['candidates']], [rows[1][0].name])
                m.run('apply', planned['planSha256']);self.assertTrue(rows[0][0].exists());self.assertFalse(rows[1][0].exists())

    def test_large_real_plan_file_round_trips_and_budget_rejection_creates_no_plan(self):
        with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
            _, stages, _, c = self.fixture(directory, stack)
            plan = m.make_plan(c)
            plan['preserved'] = [{'stageId': format(i, '064x'), 'reason': 'unknown_or_incomplete'} for i in range(10000)]
            self.assertGreater(len(m.body(plan)), m.LIMIT)
            with patch.object(m, 'PLAN_BYTES', len(m.body(plan)) - 1), self.assertRaisesRegex(ValueError, 'plan_budget'):m.save_plan(plan)
            self.assertFalse((stages / '.retention').exists())
            saved = m.save_plan(plan);self.assertEqual(m.save_plan(plan), saved)
            path = stages / '.retention' / 'plans' / (saved['planSha256'] + '.json')
            self.assertEqual(json.loads(m.read(path, limit=m.PLAN_BYTES)), plan)
            # This boundary test exercises large plan serialization/replay;
            # no archive candidates or filesystem deletion are mocked.
            with patch.object(m, 'make_plan', return_value=plan):
                result = m.run('apply', saved['planSha256']);self.assertEqual(result['removedStages'], 0)


if __name__ == '__main__':unittest.main()
