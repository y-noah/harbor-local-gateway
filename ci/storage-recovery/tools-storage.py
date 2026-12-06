#!/usr/bin/env python3
"""宿主工具同盘存储协调器；固定控制入口，不操作业务容器或数据库。"""
import contextlib
import ctypes
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import resource
import shutil
import signal
import stat
import subprocess
import sys
import uuid

CONFIG = Path('/etc/harbor-storage-tools-paths.json')
PROFILE = Path('/etc/harbor-storage-tools.json')
INSTANCE_LOCK = Path('/run/harbor-entry/controller-state.lock')
CONTROL = Path('/var/lib/harbor-storage-tools-control')
DATA = Path('/sdc-disk/harbor-data/tools')
CANONICAL = Path('/opt/harbor-storage-tools')
LEGACY_HISTORY = Path('/opt/harbor-storage-tools-history')
HOST = Path('/usr/local/lib/harbor')
CONSUMERS = (Path('/usr/local/bin/harbor-gateway-deploy'),) + tuple(HOST / name for name in (
    'gateway-entry-controller.py', 'gateway-source-recovery.py',
    'harbor-pg-storage-host.py', 'local-assurance-deploy.py', 'postgres-usage-cascade.py',
    'periodic-receive.py')) + tuple(Path('/etc/systemd/system') / name for name in (
    'harbor-postgres-backup.service', 'harbor-postgres-backup-schedule.service.d/95-tools-storage.conf',
    'harbor-postgres-maintain-base.service', 'harbor-postgres-periodic-ssh.service',
    'harbor-storage-tools-views.service'))
HELPERS = ('install-tools.py', 'install-pg-tools.py', 'rotate-tools.py')
CANCELLED = False


def cancelled():
    return CANCELLED


class Refused(RuntimeError):
    pass


def need(value, code):
    if not value:
        raise Refused('tools_storage_' + code)


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def identity(path):
    info = path.lstat()
    need(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022, 'directory_untrusted')
    return [info.st_dev, info.st_ino]


def directory(path):
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
    try:
        need(path.is_absolute() and str(path) == os.path.normpath(path), 'path_invalid')
        for part in path.parts[1:]:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd); fd = child
            info = os.fstat(fd)
            need(info.st_uid == 0 and not info.st_mode & 0o022, 'directory_untrusted')
        return fd
    except BaseException:
        os.close(fd)
        raise


def read(path, private=True):
    parent = directory(path.parent)
    try:
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        try:
            info = os.fstat(fd)
            need(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1 and
                 not info.st_mode & 0o022 and (not private or stat.S_IMODE(info.st_mode) == 0o600) and
                 info.st_size <= 1048576, 'control_untrusted')
            raw = os.read(fd, 1048577)
            need(len(raw) == info.st_size, 'control_changed')
            return raw
        finally:
            os.close(fd)
    finally:
        os.close(parent)


def sync(path):
    fd = directory(path)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def save(path, value):
    pending = path.with_name('.' + path.name + '.next')
    if pending.exists() or pending.is_symlink():
        read(pending); pending.unlink()
    fd = os.open(pending, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'wb', closefd=False) as handle:
            handle.write(value if isinstance(value, bytes) else (json.dumps(value, sort_keys=True) + '\n').encode())
            handle.flush(); os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(pending, path); sync(path.parent)


def mkdir(path, mode=0o700):
    if not path.exists() and not path.is_symlink():
        path.mkdir(mode=mode); path.chmod(mode); sync(path.parent)
    fd = directory(path); os.close(fd)
    need(stat.S_IMODE(path.lstat().st_mode) == mode, 'directory_mode')


@contextlib.contextmanager
def lease(exclusive):
    mkdir(CONTROL)
    fd = os.open(CONTROL / 'lease', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        need(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1 and
             stat.S_IMODE(info.st_mode) == 0o600, 'lease_untrusted')
        fcntl.flock(fd, (fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH) | fcntl.LOCK_NB)
        current = (CONTROL / 'lease').lstat()
        need((info.st_dev, info.st_ino) == (current.st_dev, current.st_ino), 'lease_changed')
        yield fd
    finally:
        os.close(fd)


@contextlib.contextmanager
def instance_lease():
    # Legacy storage Host calls use this lock before launching the fixed Node
    # path. Keep its reviewed source untouched and serialize all view changes.
    parent = directory(INSTANCE_LOCK.parent)
    fd = None
    try:
        fd = os.open(INSTANCE_LOCK.name, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK,
                     0o600, dir_fd=parent)
        info = os.fstat(fd)
        need(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1 and
             stat.S_IMODE(info.st_mode) == 0o600, 'instance_lock_untrusted')
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        current = INSTANCE_LOCK.lstat()
        need((info.st_dev, info.st_ino) == (current.st_dev, current.st_ino), 'instance_lock_changed')
        yield
        current = INSTANCE_LOCK.lstat()
        need((info.st_dev, info.st_ino) == (current.st_dev, current.st_ino), 'instance_lock_changed')
    finally:
        if fd is not None: os.close(fd)
        os.close(parent)


def state():
    try:
        return json.loads(read(CONTROL / 'state.json'))
    except FileNotFoundError:
        return None


def configuration():
    try:
        raw = read(CONFIG)
    except FileNotFoundError:
        need(state() is None, 'configuration_missing_after_adopt')
        return None, None
    value = json.loads(raw)
    need(isinstance(value, dict) and type(value.get('version')) is int and value['version'] == 1 and
         type(value.get('enabled')) is bool, 'configuration_invalid')
    if not value['enabled']:
        need(set(value) == {'version', 'enabled'} and state() is None, 'disabled_after_adopt')
        return None, None
    need(set(value) == {'version', 'enabled', 'id', 'diskUuid', 'source', 'consumers', 'helpers'}, 'configuration_invalid')
    need(str(uuid.UUID(value['id'])) == value['id'] and str(uuid.UUID(value['diskUuid'])) == value['diskUuid'], 'configuration_invalid')
    source = value['source']
    need(isinstance(source, dict) and set(source) == {'currentIdentity', 'profileSha256', 'receiptSha256', 'history'}, 'source_invalid')
    need(isinstance(source['history'], dict), 'source_invalid')
    for item in [source['currentIdentity'], *[entry.get('previousIdentity') for entry in source['history'].values()]]:
        need(isinstance(item, list) and len(item) == 2 and all(type(x) is int and x >= 0 for x in item), 'source_invalid')
    for item in [source['profileSha256'], source['receiptSha256'], *[entry.get('journalSha256') for entry in source['history'].values()]]:
        need(isinstance(item, str) and re.fullmatch('[a-f0-9]{64}', item), 'source_invalid')
    for name, entry in source['history'].items():
        need(str(uuid.UUID(name)) == name and set(entry) == {'previousIdentity', 'journalSha256'}, 'source_invalid')
    need(isinstance(value['consumers'], dict) and set(value['consumers']) == {str(x) for x in CONSUMERS}, 'consumers_incomplete')
    for expected in value['consumers'].values():
        need(isinstance(expected, str) and re.fullmatch('[a-f0-9]{64}', expected), 'consumers_invalid')
    need(isinstance(value['helpers'], dict) and set(value['helpers']) == set(HELPERS) and
         all(isinstance(x, str) and re.fullmatch('[a-f0-9]{64}', x) for x in value['helpers'].values()), 'helpers_invalid')
    return value, digest(raw)


def policy_digest(config):
    return digest(json.dumps({key: value for key, value in config.items() if key not in {'consumers', 'helpers'}}, sort_keys=True).encode())


def command(argv):
    return subprocess.run(argv, check=True, capture_output=True, timeout=120,
                          env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C'}).stdout


def disk(config):
    row = json.loads(command(['/usr/bin/findmnt', '--json', '--target', str(DATA.parent), '--output', 'UUID,TARGET']))
    entries = row.get('filesystems')
    need(isinstance(entries, list) and len(entries) == 1 and entries[0].get('uuid') == config['diskUuid'] and
         entries[0].get('target') == '/sdc-disk', 'disk_identity')
    parent = directory(DATA.parent); os.close(parent)


def consumers(config):
    for path in CONSUMERS:
        raw = read(path, private=False)
        need(digest(raw) == config['consumers'][str(path)], 'consumer_changed')
    for name in HELPERS:
        need(digest(read(Path(__file__).with_name(name), private=False)) == config['helpers'][name], 'helper_changed')


def load(name):
    path = Path(__file__).with_name(name + '.py')
    read(path, private=False)
    spec = importlib.util.spec_from_file_location('harbor_store_' + name.replace('-', '_'), path)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    installer = getattr(module, 'b', module)
    if hasattr(installer, 'check_cancel'):
        original = installer.check_cancel
        def checked_cancel():
            if cancelled(): raise installer.Refused('cancelled')
            original()
        installer.check_cancel = checked_cancel
    return module


def mount_path(path):
    return str(path).replace('\\', '\\134').replace(' ', '\\040').replace('\t', '\\011').replace('\n', '\\012')


def mount_count(path):
    # Exact mount targets only; an ancestor mount does not make a bind view.
    target = mount_path(path)
    return sum(line.split()[4] == target for line in Path('/proc/self/mountinfo').read_text().splitlines())


def mounted(path):
    return mount_count(path) > 0


def reject_submounts(roots):
    targets = {line.split()[4] for line in Path('/proc/self/mountinfo').read_text().splitlines()}
    for root in roots:
        need(not any(target.startswith(mount_path(root) + '/') for target in targets), 'nested_mount')


def views(journal):
    reject_submounts([DATA, CANONICAL, LEGACY_HISTORY])
    for target, source in [(CANONICAL, DATA / 'current'), (LEGACY_HISTORY, DATA / 'history')]:
        need(mount_count(target) == 1 and identity(target) == identity(source), 'view_mismatch')
    need(journal.get('phase') == 'ready', 'maintenance_required')
    need(identity(DATA / 'history') == journal['historyIdentity'] and
         digest(read(PROFILE)) == journal['readyProfileSha256'] and
         digest(read(CANONICAL / 'installation.json')) == journal['readyReceiptSha256'], 'ready_generation_changed')


def legacy_views(config, journal, installer):
    reject_submounts([DATA, CANONICAL, LEGACY_HISTORY])
    need(not mounted(CANONICAL) and not mounted(LEGACY_HISTORY) and
         identity(CANONICAL) == config['source']['currentIdentity'] and
         identity(LEGACY_HISTORY) == journal['oldHistoryIdentity'] and
         digest(read(installer.PROFILE)) == config['source']['profileSha256'] and
         digest(read(CANONICAL / 'installation.json')) == config['source']['receiptSha256'], 'legacy_generation_changed')


def rebind(target, source, permitted):
    reject_submounts([target, source])
    need(mount_count(target) <= 1, 'stacked_mount')
    if mounted(target):
        need(identity(target) in permitted, 'foreign_mount')
        if identity(target) == identity(source):
            return
        command(['/usr/bin/umount', '--', str(target)])
    need(not mounted(target), 'foreign_mount')
    fd = directory(target); os.close(fd)
    need(not any(target.iterdir()), 'underlay_not_empty')
    command(['/usr/bin/mount', '--bind', str(source), str(target)])
    need(mounted(target) and identity(target) == identity(source), 'view_mismatch')


def fingerprint(path, installer, *, historical=False):
    need(not cancelled(), 'cancelled')
    mount_targets = {line.split()[4] for line in Path('/proc/self/mountinfo').read_text().splitlines()}
    need(not any(target.startswith(mount_path(path) + '/') for target in mount_targets), 'nested_mount')
    if historical:
        installer.verify_historical_tool_tree(path)
    else:
        installer.verify_tool_tree(path)
    root_device = identity(path)[0]
    result = []
    for root, dirs, files in os.walk(path, followlinks=False):
        for name in sorted(dirs + files):
            need(not cancelled(), 'cancelled')
            item = Path(root) / name; info = item.lstat()
            need(info.st_dev == root_device and mount_path(item) not in mount_targets, 'nested_mount')
            if stat.S_ISLNK(info.st_mode):
                value = ['link', os.readlink(item)]
            elif stat.S_ISREG(info.st_mode):
                h = hashlib.sha256()
                with item.open('rb') as stream:
                    for chunk in iter(lambda: stream.read(1048576), b''):
                        need(not cancelled(), 'cancelled')
                        h.update(chunk)
                value = ['file', h.hexdigest()]
            else:
                value = ['directory']
            result.append([str(item.relative_to(path)), stat.S_IMODE(info.st_mode), *value])
    return digest(json.dumps(sorted(result)).encode())


def layout(config):
    disk(config); consumers(config)
    reject_submounts([DATA, CANONICAL, LEGACY_HISTORY])
    mkdir(DATA, 0o755)
    need(not mounted(DATA), 'nested_mount')
    for name, mode in [('history', 0o700), ('stage', 0o755), ('probe', 0o755)]:
        mkdir(DATA / name, mode)
        need(identity(DATA / name)[0] == identity(DATA)[0] and not mounted(DATA / name), 'cross_device')
    mkdir(CONTROL / 'rotations')


def no_abandoned_launches():
    active = CONTROL / 'active'
    if active.exists() or active.is_symlink():
        fd = directory(active); os.close(fd)
        # A killed supervisor cannot attest orphan exit. Never guess that a PID
        # disappearance, expired timeout or free flock proves those children dead.
        need(not any(active.iterdir()), 'abandoned_launch_requires_reconciliation')


def adopt(config, config_sha, rotation):
    source = config['source']; installer = rotation.b
    journal = state()
    if journal is None:
        need(not mounted(CANONICAL) and not mounted(LEGACY_HISTORY), 'source_mounted')
        need(identity(CANONICAL) == source['currentIdentity'] and
             digest(read(installer.PROFILE)) == source['profileSha256'] and
             digest(read(CANONICAL / 'installation.json')) == source['receiptSha256'], 'source_changed')
        need({x.name for x in LEGACY_HISTORY.iterdir()} == set(source['history']), 'history_changed')
        for name, expected in source['history'].items():
            entry = LEGACY_HISTORY / name
            historical = json.loads(read(entry / 'journal.json'))
            need(identity(entry / 'previous') == expected['previousIdentity'] and
                 digest(read(entry / 'journal.json')) == expected['journalSha256'] and
                 {x.name for x in entry.iterdir()} == {'previous', 'journal.json'} and
                 historical.get('status') == 'accepted' and historical.get('direction') == 'prepare' and
                 historical.get('profileTarget') == 'new' and historical.get('oldIdentity') == expected['previousIdentity'], 'history_changed')
        need(not (DATA / 'current').exists() and not any((DATA / 'history').iterdir()), 'target_not_empty')
        journal = {'version': 1, 'configSha256': config_sha, 'policyDigest': policy_digest(config),
                   'phase': 'copying', 'copies': {}, 'adopted': [], 'viewIdentities': [],
                   'historyIdentity': identity(DATA / 'history'), 'oldHistoryIdentity': identity(LEGACY_HISTORY)}
        save(CONTROL / 'state.json', journal)
    need(journal['configSha256'] == config_sha and journal['phase'] in {'copying', 'adopting', 'ready', 'legacy-ready'}, 'state_binding')
    if journal['phase'] == 'legacy-ready':
        legacy_views(config, journal, installer)
        journal['phase'] = 'copying'; journal['adopted'] = []; save(CONTROL / 'state.json', journal)
    if journal['phase'] == 'copying':
        rotation.no_jobs([CANONICAL, LEGACY_HISTORY])
        pairs = [(CANONICAL, DATA / 'current', source['currentIdentity'], False)]
        pairs += [(LEGACY_HISTORY / name / 'previous', DATA / 'history' / name / 'previous', expected['previousIdentity'], True)
                  for name, expected in source['history'].items()]
        for origin, target, old_id, historical in pairs:
            need(not cancelled(), 'cancelled')
            need(identity(origin) == old_id, 'source_changed')
            before = fingerprint(origin, installer, historical=historical)
            key = str(target)
            if key not in journal['copies']:
                if not target.parent.exists(): mkdir(target.parent)
                pending = DATA / 'stage' / (config['id'] + '-' + digest(key.encode())[:16])
                intent = journal.get('pendingCopy')
                if intent is not None:
                    need(intent['path'] == str(pending) and intent['target'] == key and intent['sha256'] == before, 'copy_intent_changed')
                if target.exists() or target.is_symlink():
                    need(intent is not None and intent.get('complete') == identity(target) and
                         fingerprint(target, installer, historical=historical) == before, 'unowned_copy')
                else:
                    if pending.exists() or pending.is_symlink():
                        need(intent is not None and intent.get('identity') == identity(pending), 'unowned_copy')
                        # Only this journal-owned, idle partial candidate may be rebuilt.
                        rotation.no_jobs([pending]); shutil.rmtree(pending); sync(pending.parent)
                    pending.mkdir(mode=0o755)
                    intent = {'path': str(pending), 'target': key, 'identity': identity(pending), 'sha256': before}
                    journal['pendingCopy'] = intent; save(CONTROL / 'state.json', journal)
                    def copy_file(origin_file, target_file):
                        need(not cancelled(), 'cancelled')
                        return shutil.copy2(origin_file, target_file)
                    shutil.copytree(origin, pending, symlinks=True, dirs_exist_ok=True, copy_function=copy_file)
                    need(fingerprint(pending, installer, historical=historical) == before == fingerprint(origin, installer, historical=historical), 'copy_changed')
                    installer.sync_tree(pending)
                    intent['complete'] = identity(pending); save(CONTROL / 'state.json', journal)
                    rotation.rename(pending, target)
                journal['copies'][key] = {'old': old_id, 'new': identity(target), 'sha256': before}
                journal.pop('pendingCopy', None); save(CONTROL / 'state.json', journal)
            need(identity(target) == journal['copies'][key]['new'] and
                 fingerprint(target, installer, historical=historical) == before == journal['copies'][key]['sha256'], 'copy_changed')
        for name, expected in source['history'].items():
            raw = read(LEGACY_HISTORY / name / 'journal.json')
            need(digest(raw) == expected['journalSha256'], 'history_changed')
            control = CONTROL / 'rotations' / name; mkdir(control)
            # Preserve the exact historical bytes, including its original inode claims.
            if (control / 'journal.json').exists(): need(read(control / 'journal.json') == raw, 'journal_changed')
            else: save(control / 'journal.json', raw)
        need(digest(read(installer.PROFILE)) == source['profileSha256'] and
             digest(read(CANONICAL / 'installation.json')) == source['receiptSha256'], 'source_changed')
        journal['phase'] = 'adopting'; save(CONTROL / 'state.json', journal)
    if journal['phase'] == 'adopting':
        need(not cancelled(), 'cancelled')
        rotation.no_jobs([CANONICAL, LEGACY_HISTORY, DATA])
        for target in [CANONICAL, LEGACY_HISTORY]:
            old = target.with_name('.' + target.name + '-adopt-' + config['id'])
            if str(target) not in journal['adopted']:
                # Save intent before rename; resume recognizes only the approved original inode.
                expected = source['currentIdentity'] if target == CANONICAL else journal.get('oldHistoryIdentity')
                if target == LEGACY_HISTORY and expected is None:
                    expected = identity(target); journal['oldHistoryIdentity'] = expected; save(CONTROL / 'state.json', journal)
                if not old.exists():
                    need(identity(target) == expected, 'source_changed'); rotation.rename(target, old)
                need(identity(old) == expected, 'old_copy_changed')
                if not target.exists(): mkdir(target, 0o755 if target == CANONICAL else 0o700)
                need(not mounted(target) and not any(target.iterdir()), 'underlay_not_empty')
                journal['adopted'].append(str(target)); save(CONTROL / 'state.json', journal)
        for target, physical in [(CANONICAL, DATA / 'current'), (LEGACY_HISTORY, DATA / 'history')]:
            rebind(target, physical, [identity(physical)])
        rotation.tree(CANONICAL, installer.configuration()[1], verify_runtime=True)
        journal['viewIdentities'] = [identity(DATA / 'current')]
        journal['readyProfileSha256'] = digest(read(installer.PROFILE))
        journal['readyReceiptSha256'] = digest(read(DATA / 'current/installation.json'))
        journal['phase'] = 'ready'; save(CONTROL / 'state.json', journal)
    views(journal)
    return {'status': 'ready', 'sourcePreserved': True}


def configure(rotation, config):
    rotation.b.DESTINATION = DATA / 'current'; rotation.b.STAGE_ROOT = DATA / 'stage'
    rotation.b.LOCK_ROOT = CANONICAL.parent
    rotation.HISTORY = DATA / 'history'; rotation.JOURNALS = CONTROL / 'rotations'
    rotation.ADOPTED_IDENTITIES = {tuple(entry['old']): entry['new'] for entry in state()['copies'].values()}
    if (DATA / 'current').exists():
        need(identity(DATA / 'current')[0] == identity(DATA)[0] and not mounted(DATA / 'current'), 'cross_device')


def operate(action, hook=None):
    need(action in {'adopt', 'prepare', 'install-node', 'install-pg', 'accept', 'rollback', 'restore-views', 'restore-ready', 'restore-legacy', 'refresh-consumers'}, 'action_invalid')
    with instance_lease(), lease(True):
        no_abandoned_launches()
        config, config_sha = configuration()
        if action == 'restore-views' and config is None:
            return {'status': 'legacy'}
        need(config is not None, 'not_enabled')
        need(not cancelled(), 'cancelled')
        layout(config)
        rotation = load('rotate-tools')
        if action == 'adopt': return adopt(config, config_sha, rotation)
        journal = state()
        need(journal is not None and journal.get('policyDigest') == policy_digest(config) and
             identity(DATA / 'history') == journal['historyIdentity'], 'state_binding')
        if action == 'restore-legacy':
            need(journal['configSha256'] == config_sha and journal['phase'] in {'copying', 'adopting', 'ready', 'legacy-ready'} and
                 digest(read(rotation.b.PROFILE)) == config['source']['profileSha256'], 'legacy_generation_changed')
            rotation.no_jobs([CANONICAL, LEGACY_HISTORY, DATA])
            journal['phase'] = 'adopting'; save(CONTROL / 'state.json', journal)
            for target, physical, expected in [(CANONICAL, DATA / 'current', config['source']['currentIdentity']),
                                               (LEGACY_HISTORY, DATA / 'history', journal['oldHistoryIdentity'])]:
                old = target.with_name('.' + target.name + '-adopt-' + config['id'])
                if old.exists():
                    need(identity(old) == expected and mount_count(target) <= 1, 'old_copy_changed')
                    if mounted(target):
                        need(identity(target) == identity(physical), 'foreign_mount')
                        command(['/usr/bin/umount', '--', str(target)])
                    if target.exists():
                        need(not mounted(target) and not any(target.iterdir()), 'underlay_not_empty'); target.rmdir(); sync(target.parent)
                    rotation.rename(old, target)
                need(identity(target) == expected, 'legacy_generation_changed')
            legacy_views(config, journal, rotation.b)
            rotation.tree(CANONICAL, rotation.b.configuration()[1], verify_runtime=True)
            journal['phase'] = 'legacy-ready'; save(CONTROL / 'state.json', journal)
            return {'status': 'legacy-ready', 'sourcePreserved': True, 'candidatesPreserved': True}
        if action == 'refresh-consumers':
            need(journal['phase'] in {'ready', 'legacy-ready'}, 'maintenance_required')
            if journal['phase'] == 'legacy-ready': legacy_views(config, journal, rotation.b)
            else: views(journal)
            rotation.no_jobs([CANONICAL, LEGACY_HISTORY, DATA])
            journal['configSha256'] = config_sha; save(CONTROL / 'state.json', journal)
            return {'status': journal['phase'], 'consumerBindingsRefreshed': True}
        if action == 'restore-views' and journal['phase'] == 'legacy-ready':
            legacy_views(config, journal, rotation.b)
            return {'status': 'legacy-ready'}
        need(journal is not None and journal['configSha256'] == config_sha and
             journal['phase'] in {'ready', 'maintenance'}, 'state_binding')
        if action == 'restore-views':
            need(journal['phase'] == 'ready' and identity(DATA / 'current') in journal['viewIdentities'], 'state_binding')
            need(digest(read(PROFILE)) == journal['readyProfileSha256'] and
                 digest(read(DATA / 'current/installation.json')) == journal['readyReceiptSha256'], 'ready_generation_changed')
            rotation.no_jobs([CANONICAL, LEGACY_HISTORY, DATA])
            rotation.tree(DATA / 'current', rotation.b.configuration()[1], verify_runtime=True)
            for target, physical in [(CANONICAL, DATA / 'current'), (LEGACY_HISTORY, DATA / 'history')]:
                rebind(target, physical, [identity(physical)])
            views(journal)
            return {'status': 'ready', 'viewsRestored': True}
        configure(rotation, config)
        if action == 'restore-ready':
            # Only the exact last ready generation may reopen after a failure
            # that did not advance its tree/profile. No candidate or backup is deleted.
            need(identity(DATA / 'current') in journal['viewIdentities'] and
                 digest(read(rotation.b.PROFILE)) == journal['readyProfileSha256'] and
                 digest(read(DATA / 'current/installation.json')) == journal['readyReceiptSha256'], 'ready_generation_changed')
            rotation.no_jobs([CANONICAL, LEGACY_HISTORY, DATA])
            rotation.tree(DATA / 'current', rotation.b.configuration()[1], verify_runtime=True)
            rebind(CANONICAL, DATA / 'current', journal['viewIdentities'])
            need(mounted(LEGACY_HISTORY) and identity(LEGACY_HISTORY) == journal['historyIdentity'], 'view_mismatch')
            journal['phase'] = 'ready'; save(CONTROL / 'state.json', journal); views(journal)
            return {'status': 'ready', 'lastReadyGenerationRestored': True}
        if journal['phase'] == 'ready': views(journal)
        # A failure/crash leaves this durable admission fence in force.
        journal['phase'] = 'maintenance'; save(CONTROL / 'state.json', journal)
        if hook: hook('maintenance')
        need(not cancelled(), 'cancelled')
        rotation.no_jobs([CANONICAL, LEGACY_HISTORY, DATA])
        if action in {'prepare', 'accept', 'rollback'}:
            if action == 'accept':
                proof = json.loads(read(DATA / 'current/postgres/installation.json'))
                _, profile = rotation.b.configuration()
                need(proof.get('postgresHostToolsInstalled') is True and proof.get('privateClusterBackupVerified') is True and
                     all(proof.get(key) == profile[key] for key in ('revision', 'businessImage', 'infrastructureImage')), 'pg_tools_incomplete')
            result = rotation.run(action, hook=hook)
        elif action == 'install-node':
            raw, profile = rotation.b.configuration(); rotation.b.install(raw, profile)
            result = {'ok': True, 'status': 'node_app_installed', 'postgresHostToolsInstalled': False}
        elif action == 'install-pg':
            pg = load('install-pg-tools')
            pg.ROOT = DATA / 'current'; pg.DESTINATION = pg.ROOT / 'postgres'
            pg.STAGE_ROOT = DATA / 'stage'; pg.PROBE_ROOT = DATA / 'probe'
            raw, profile = pg.b.configuration(); pg.install(raw, profile)
            result = {'ok': True, 'status': 'postgres_host_tools_installed',
                      'postgresHostToolsInstalled': True, 'productionClusterAccessed': False}
        else:
            raise Refused('tools_storage_action_invalid')
        need(configuration()[1] == config_sha, 'configuration_changed')
        need(not cancelled(), 'cancelled')
        if action in {'accept', 'rollback'}:
            permitted = list(journal['viewIdentities'])
            if identity(DATA / 'current') not in permitted: permitted.append(identity(DATA / 'current'))
            # Persist the validated candidate before its bind becomes visible.
            # A later rollback must recognize it even if ready was never saved.
            journal['viewIdentities'] = permitted
            save(CONTROL / 'state.json', journal)
            rebind(CANONICAL, DATA / 'current', permitted)
            if hook: hook('bind-refreshed')
            need(identity(CANONICAL) == identity(DATA / 'current'), 'view_mismatch')
            rotation.tree(CANONICAL, rotation.b.configuration()[1], verify_runtime=True)
            journal['viewIdentities'] = [identity(DATA / 'current')]
            journal['readyProfileSha256'] = digest(read(rotation.b.PROFILE))
            journal['readyReceiptSha256'] = digest(read(DATA / 'current/installation.json'))
            journal['phase'] = 'ready'; save(CONTROL / 'state.json', journal)
            views(journal)
        return result


def run_with_cancellation(arguments, *, timeout=None, input=None, capture_output=False, check=False, **options):
    """保留run返回/超时语义；到期取消launcher，不SIGKILL其监督者。"""
    if input is not None:
        if options.get('stdin') is not None: raise ValueError('stdin and input arguments may not both be used')
        options['stdin'] = subprocess.PIPE
    if capture_output:
        if options.get('stdout') is not None or options.get('stderr') is not None:
            raise ValueError('stdout and stderr may not be used with capture_output')
        options.update(stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    process = subprocess.Popen(arguments, **options)
    try:
        try:
            stdout, stderr = process.communicate(input, timeout=timeout)
        except BaseException as original:
            # TimeoutExpired/KeyboardInterrupt do not attest the Node operation's
            # outcome. Cancel its supervisor and wait for its normal cleanup.
            try:
                if process.poll() is None:
                    try: process.send_signal(signal.SIGTERM)
                    except ProcessLookupError: pass
                process.communicate()
            except BaseException as cleanup:
                raise original from cleanup
            raise
        if check and process.returncode:
            raise subprocess.CalledProcessError(process.returncode, arguments, stdout, stderr)
        return subprocess.CompletedProcess(arguments, process.returncode, stdout, stderr)
    finally:
        for pipe in (process.stdin, process.stdout, process.stderr):
            if pipe is not None: pipe.close()


def launch(argv):
    need(argv and argv[0] == str(CANONICAL / 'node/bin/node'), 'command_invalid')
    child = None
    pending_signal = None
    def cancel_adopted(signum):
        # Once Node has exited, only direct adopted children belong to this
        # supervisor. Pin the process, then confirm it is still our live child;
        # never send a signal to a possibly reused numeric PID.
        children = Path('/proc/self/task') / str(os.getpid()) / 'children'
        for value in children.read_text().split():
            pid = int(value)
            try:
                descriptor = os.pidfd_open(pid)
            except ProcessLookupError:
                continue
            try:
                try: waited, _ = os.waitpid(pid, os.WNOHANG)
                except ChildProcessError: continue
                if waited == 0:
                    try: signal.pidfd_send_signal(descriptor, signum)
                    except ProcessLookupError: pass
            finally:
                os.close(descriptor)
    def forward(signum, _frame):
        nonlocal pending_signal
        pending_signal = signum
        if child is not None and child.poll() is None:
            try: child.send_signal(signum)
            except ProcessLookupError: pass
        elif child is not None:
            cancel_adopted(signum)
    # Register before creating an active receipt or spawning the tool, including
    # cancellation in the small startup interval before Popen returns.
    previous = {signum: signal.signal(signum, forward) for signum in
                (signal.SIGTERM, signal.SIGINT, signal.SIGHUP, signal.SIGQUIT)}
    try:
        with lease(False) as fd:
            config, config_sha = configuration()
            if config is not None:
                disk(config); consumers(config)
                journal = state()
                need(journal is not None and journal['configSha256'] == config_sha, 'state_binding')
                if journal['phase'] == 'legacy-ready': legacy_views(config, journal, load('install-tools'))
                else: views(journal)
            if pending_signal is not None: return -pending_signal
            libc = ctypes.CDLL(None, use_errno=True)
            need(libc.prctl(36, 1, 0, 0, 0) == 0, 'subreaper_required')
            active = CONTROL / 'active'; mkdir(active)
            invocation = active / (str(uuid.uuid4()) + '.json')
            save(invocation, {'version': 1, 'supervisorPid': os.getpid(), 'status': 'starting'})
            if pending_signal is not None:
                invocation.unlink(); sync(active); return -pending_signal
            try:
                child = subprocess.Popen(argv, pass_fds=(fd,))
            except OSError:
                invocation.unlink(); sync(active)
                raise
            if pending_signal is not None and child.poll() is None:
                try: child.send_signal(pending_signal)
                except ProcessLookupError: pass
            code = child.wait()
            while True:
                if pending_signal is not None: cancel_adopted(pending_signal)
                try: os.waitpid(-1, 0)
                except ChildProcessError: break
            invocation.unlink(); sync(active)
            return code
    finally:
        for signum, handler in previous.items(): signal.signal(signum, handler)


def main():
    need(os.getuid() == 0 and os.geteuid() == 0, 'root_required')
    need(Path(__file__) == HOST / 'storage-recovery/tools-storage.py', 'fixed_entry_required')
    need(len(sys.argv) >= 2, 'arguments')
    if sys.argv[1:3] == ['run', '--']:
        code = launch(sys.argv[3:])
        if code < 0:
            # Callers distinguish an unknown signalled operation from an
            # ordinary nonzero result. Preserve waitpid semantics after reaping.
            signum = -code
            resource.setrlimit(resource.RLIMIT_CORE, (0, resource.getrlimit(resource.RLIMIT_CORE)[1]))
            if signum != signal.SIGKILL: signal.signal(signum, signal.SIG_DFL)
            os.kill(os.getpid(), signum)
            raise Refused('tools_storage_signal_exit_failed')
        return code
    def cancel(_signum, _frame):
        global CANCELLED
        CANCELLED = True
    signal.signal(signal.SIGTERM, cancel); signal.signal(signal.SIGINT, cancel)
    need(len(sys.argv) == 2 and sys.argv[1] in {'adopt', 'prepare', 'install-node', 'install-pg', 'accept', 'rollback', 'restore-views', 'restore-ready', 'restore-legacy', 'refresh-consumers'}, 'arguments')
    print(json.dumps(operate(sys.argv[1])))
    return 0


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Exception as error:
        print(json.dumps({'error': str(error) if isinstance(error, Refused) else 'tools_storage_unavailable'}), file=sys.stderr)
        raise SystemExit(1)
