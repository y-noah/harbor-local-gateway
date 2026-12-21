#!/usr/bin/env python3
"""Offline, root-only retention of authenticated image-stage archives."""
import argparse
import base64
import ctypes
from contextlib import contextmanager
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tarfile
import tempfile

ROOT = Path('/var/lib/harbor-image-staging')
CONFIG = Path('/etc/harbor-image-stage-retention.json')
DEPLOY_CONFIG = Path('/etc/harbor-gateway-deploy.json')
RELEASES = Path('/var/lib/harbor-postgres-upgrades')
ROTATIONS = Path('/opt/harbor-storage-tools-history')
DOCKER_SOCKET = Path('/run/docker.sock')
FIXED_REFERENCES = [
    Path('/var/lib/harbor-entry/active.json'),
    Path('/run/harbor-entry/controller-state.json'),
    Path('/etc/harbor-entry/controller.json'),
    Path('/etc/harbor-entry/candidate/harbor-gateway-legacy-transparent.json'),
    Path('/etc/harbor-entry/legacy/harbor-gateway-legacy-transparent.json'),
    Path('/etc/harbor-postgres-runtime-upgrade.json'),
    Path('/etc/harbor-storage-tools.json'),
    Path('/etc/harbor-storage-tools-rotation.json'),
    Path('/opt/harbor-storage-tools/installation.json'),
]
LOCKS = [Path('/run/harbor-gateway-deploy.lock'), Path('/run/harbor-entry/controller-state.lock'),
         Path('/opt/.harbor-storage-tools.lock'), Path('/etc/harbor-storage-tools.json')]
UID = 0
LIMIT = 1024**2
PLAN_BYTES = 16 * LIMIT
SHA = re.compile(r'[a-f0-9]{64}\Z')
REVISION = re.compile(r'[a-f0-9]{40}\Z')
UUID = re.compile(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\Z')
FILES = {'receipt.json', 'image.oci.tar', 'load.stdout', 'load.stderr'}


def need(ok, code):
    if not ok:
        raise ValueError('image_stage_retention_' + code)


def require_root():
    need(os.getuid() == 0 and os.geteuid() == 0, 'root_required')


def body(value):
    return (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode()


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def trusted(path, directory=False):
    path = Path(path)
    for parent in [*reversed(path.parents), path]:
        info = parent.lstat()
        is_dir = directory if parent == path else True
        need((stat.S_ISDIR(info.st_mode) if is_dir else stat.S_ISREG(info.st_mode)) and info.st_uid == UID and not info.st_mode & 0o022, 'path_trust')
        if not is_dir:
            need(info.st_nlink == 1, 'file_links')
    return info


def read(path, optional=False, limit=LIMIT):
    if optional and not os.path.lexists(path):
        return None
    trusted(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        need(info.st_size <= limit and stat.S_IMODE(info.st_mode) == 0o600, 'control_budget_mode')
        raw = stream.read(limit + 1)
        need(len(raw) == info.st_size, 'control_changed')
        return raw


def identity(path):
    s = path.lstat()
    return [s.st_dev, s.st_ino, s.st_mode, s.st_uid, s.st_nlink, s.st_size, s.st_mtime_ns, s.st_ctime_ns]


def atomic(path, value):
    trusted(path.parent, True)
    fd, name = tempfile.mkstemp(prefix='.retention-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as f:
            os.fchmod(f.fileno(), 0o600);f.write(body(value));f.flush();os.fsync(f.fileno())
        os.replace(name, path);sync(path.parent)
    finally:
        Path(name).unlink(missing_ok=True)


def sync(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def private_directory(path):
    if not os.path.lexists(path):
        path.mkdir(mode=0o700);sync(path.parent)
    s = trusted(path, True);need(stat.S_IMODE(s.st_mode) == 0o700, 'maintenance_mode')


def rename(source, target):
    # Use the same no-replace primitive as storage-recovery/rotate-tools.py.
    libc = ctypes.CDLL(None, use_errno=True);call = libc.renameat2
    call.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint];call.restype = ctypes.c_int
    if call(-100, os.fsencode(source), -100, os.fsencode(target), 1):
        raise OSError(ctypes.get_errno(), 'image stage quarantine no-replace refused')
    sync(source.parent);sync(target.parent)


def configuration():
    raw = read(CONFIG, optional=True)
    if raw is None:
        return None
    c = json.loads(raw)
    need(isinstance(c, dict) and set(c) == {'enabled', 'keepRevisions', 'pinnedRevisions', 'pinnedStageIds'} and type(c['enabled']) is bool, 'configuration')
    need(type(c['keepRevisions']) is int and c['keepRevisions'] >= 3, 'keep_revisions')
    for key, pattern in [('pinnedRevisions', REVISION), ('pinnedStageIds', SHA)]:
        need(isinstance(c[key], list) and len(c[key]) <= 4096 and len(set(c[key])) == len(c[key]) and all(isinstance(x, str) and pattern.fullmatch(x) for x in c[key]), 'pins')
    return c


@contextmanager
def locks():
    fds = []
    try:
        for path in LOCKS:
            trusted(path)
            fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK);fds.append(fd)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            need(identity(path)[:2] == [os.fstat(fd).st_dev, os.fstat(fd).st_ino], 'lock_changed')
        yield
    finally:
        for fd in reversed(fds):
            os.close(fd)


def image_module():
    path = Path(__file__).with_name('release-image.py');trusted(path)
    spec = importlib.util.spec_from_file_location('retention_image_stage', path)
    m = importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
    return m


def collect(value, refs):
    if isinstance(value, dict):
        for v in value.values():collect(v, refs)
    elif isinstance(value, list):
        for v in value:collect(v, refs)
    elif isinstance(value, str) and (re.fullmatch(r'.+(?::[a-f0-9]{40}|@sha256:[a-f0-9]{64})', value) or re.fullmatch(r'sha256:[a-f0-9]{64}', value) or REVISION.fullmatch(value)):
        refs.add(value)


def docker_socket_identity():
    trusted(DOCKER_SOCKET.parent, True);s = DOCKER_SOCKET.lstat()
    need(stat.S_ISSOCK(s.st_mode) and s.st_uid == UID and not s.st_mode & 0o002 and s.st_nlink == 1, 'docker_socket')
    return [s.st_dev, s.st_ino, s.st_ctime_ns]


def docker_images():
    socket_before = docker_socket_identity()
    endpoint = ['/usr/bin/docker', '--host', 'unix://' + str(DOCKER_SOCKET)]
    environment = {'PATH': '/usr/bin:/bin', 'HOME': '/nonexistent', 'DOCKER_CONFIG': '/nonexistent', 'LANG': 'C', 'LC_ALL': 'C'}
    def command(args):
        r = subprocess.run([*endpoint, *args], capture_output=True, timeout=60, env=environment)
        need(r.returncode == 0 and len(r.stdout) <= 8 * LIMIT, 'container_inventory')
        return r.stdout
    ids = sorted(command(['ps', '-aq', '--no-trunc']).decode().split())
    need(len(ids) <= 4096 and len(ids) == len(set(ids)) and all(SHA.fullmatch(v) for v in ids), 'container_inventory')
    if not ids:
        need(docker_socket_identity() == socket_before, 'docker_socket_changed');return []
    rows = json.loads(command(['inspect', *ids]));need(isinstance(rows, list) and sorted(r.get('Id', '') for r in rows) == ids, 'container_inventory')
    result = []
    for row in rows:
        need(isinstance(row.get('Image'), str) and re.fullmatch(r'sha256:[a-f0-9]{64}', row['Image']) and isinstance(row.get('Config', {}).get('Image'), str), 'container_image')
        labels = row['Config'].get('Labels') or {};need(isinstance(labels, dict), 'container_labels')
        selected = {k: labels[k] for k in ['org.opencontainers.image.revision', 'com.harbor.publisher-business-image'] if k in labels}
        need(all(isinstance(v, str) for v in selected.values()), 'container_labels')
        result.append([row['Id'], row['Image'], row['Config']['Image'], selected])
    need(docker_socket_identity() == socket_before, 'docker_socket_changed')
    return sorted(result)


def references():
    """Only fixed control roots are read; never follow a path from a profile."""
    refs, sources = set(), {}
    def control(path):
        raw = read(path, optional=True);sources[str(path)] = None if raw is None else sha(raw)
        if raw is None:return None
        value = json.loads(raw);need(isinstance(value, dict), 'reference_shape');collect(value, refs);return value
    for path in [DEPLOY_CONFIG, *FIXED_REFERENCES]:control(path)
    if RELEASES.exists():
        trusted(RELEASES, True)
        active = control(FIXED_REFERENCES[0]) or {}
        current = active.get('approval', {}).get('deploymentId')
        for d in sorted(RELEASES.iterdir()):
            if d.name == 'runners':continue
            need(UUID.fullmatch(d.name), 'release_inventory');trusted(d, True)
            raw = read(d / 'release.json');r = json.loads(raw)
            need(isinstance(r, dict) and r.get('contract') == 'harbor-postgres-runtime-upgrade-v1' and isinstance(r.get('phase'), str), 'release_record')
            if r['phase'] not in ['complete', 'rolled-back-pg'] or d.name == current:
                sources[str(d / 'release.json')] = sha(raw);collect(r, refs)
    if ROTATIONS.exists():
        trusted(ROTATIONS, True)
        for d in sorted(ROTATIONS.iterdir()):
            need(UUID.fullmatch(d.name), 'rotation_inventory');trusted(d, True)
            r = control(d / 'journal.json');need(isinstance(r, dict) and r.get('version') == 1, 'rotation_record')
            # Retained previous/replaced trees are still real rollback inputs.
            for key in ['oldProfile', 'newProfile']:
                raw = base64.b64decode(r[key], validate=True);need(len(raw) <= LIMIT, 'rotation_profile')
                value = json.loads(raw);need(isinstance(value, dict), 'rotation_profile');collect(value, refs)
            for name in ['previous', 'replaced']:
                p = d / name
                if os.path.lexists(p):trusted(p, True);control(p / 'installation.json')
    containers = docker_images()
    for row in containers:collect(row[1:], refs)
    return refs, sha(body({'sources': sources, 'containers': containers}))


def tree(directory, allow_missing=False, expected=None):
    s = trusted(directory, True);need(stat.S_IMODE(s.st_mode) == 0o700, 'stage_mode')
    names = set(p.name for p in directory.iterdir())
    need(names <= FILES | {'empty-docker-config'} and (allow_missing or names == FILES | {'empty-docker-config'}), 'stage_contents')
    result = {'directory': [s.st_dev, s.st_ino], 'files': {}, 'emptyDirectory': None}
    for name in sorted(names):
        p = directory / name
        if name == 'empty-docker-config':
            ds = trusted(p, True);need(stat.S_IMODE(ds.st_mode) == 0o700 and not list(p.iterdir()), 'docker_config_not_empty')
            result['emptyDirectory'] = [ds.st_dev, ds.st_ino]
        else:
            fs = trusted(p);need(stat.S_IMODE(fs.st_mode) == 0o600 and (name == 'image.oci.tar' or fs.st_size <= LIMIT), 'stage_file')
            result['files'][name] = identity(p)
    if expected is not None:
        need(result['directory'] == expected['directory'] and all(expected['files'].get(k) == v for k, v in result['files'].items()) and (result['emptyDirectory'] is None or result['emptyDirectory'] == expected['emptyDirectory']), 'stage_changed')
    return result


def stage_identity(directory, helper, deploy):
    need(stat.S_IMODE(trusted(directory, True).st_mode) == 0o700, 'stage_mode')
    r = json.loads(read(directory / 'receipt.json'))
    need(isinstance(r, dict) and isinstance(r.get('identity'), dict) and r.get('contract') == 'harbor-image-stage-v1' and r.get('stageId') == directory.name, 'stage_receipt')
    v = helper.identity({'action': 'prepare-image', **r['identity']}, {**deploy, 'image_staging_enabled': True})
    need(helper.stage_id(v) == directory.name, 'stage_binding')
    return r, v


def stage(directory, helper, deploy):
    witness = tree(directory);r, v = stage_identity(directory, helper, deploy)
    need(r.get('contract') == 'harbor-image-stage-v1' and r.get('stageId') == directory.name and r.get('phase') == 'complete' and type(r.get('loadClientExitCode')) is int and r['loadClientExitCode'] == 0 and all(r.get(k) is True for k in ['loadCompleted', 'nativeImageImported', 'allConfigAndLayersVerified']) and all(r.get(k) is False for k in ['ciVerified', 'deploymentAllowed', 'businessContainersTouched']), 'stage_not_complete')
    # Identity validation reuses the installed transport contract, not CI claims.
    need(r.get('imageId') in {v['configDigest'], v['manifestDigest']}, 'stage_binding')
    helper.archive_hash(directory / 'image.oci.tar', v)
    helper.validate_archive(directory / 'image.oci.tar', v)
    tree(directory, expected=witness)
    return {'stageId': directory.name, 'identity': v, 'witness': witness, 'receiptSha256': sha(read(directory / 'receipt.json')), 'completedNs': (directory / 'receipt.json').stat().st_mtime_ns}


def make_plan(c):
    need(stat.S_IMODE(trusted(ROOT, True).st_mode) == 0o700, 'stage_root_mode');deploy_raw = read(DEPLOY_CONFIG);deploy = json.loads(deploy_raw)
    refs, ref_digest = references();helper = image_module();rows, preserved, hints = [], [], []
    for d in sorted(ROOT.iterdir()):
        if d.name == '.retention':continue
        try:
            need(SHA.fullmatch(d.name), 'unknown_stage')
            rows.append(stage(d, helper, deploy))
        except (ValueError, OSError, TypeError, KeyError, tarfile.TarError):
            preserved.append({'stageId': d.name, 'reason': 'unknown_or_incomplete'})
            # A damaged archive cannot qualify for deletion or count as a kept
            # version. Its root-owned identity may only strengthen protection.
            try:
                need(SHA.fullmatch(d.name), 'unknown_stage')
                _, value = stage_identity(d, helper, deploy);hints.append({'stageId': d.name, 'identity': value})
            except (ValueError, OSError, TypeError, KeyError):pass
    need(set(c['pinnedStageIds']) <= {r['stageId'] for r in rows}, 'pin_not_authenticated')
    revisions = {}
    for row in rows:
        if row['identity']['role'] == 'gateway':
            rev = row['identity']['image'].rsplit(':', 1)[1];revisions[rev] = max(revisions.get(rev, 0), row['completedNs'])
    newest = sorted(revisions, key=lambda rev: (revisions[rev], rev), reverse=True)[:c['keepRevisions']]
    retained = set(newest) | set(c['pinnedRevisions']);candidates = []
    pinned_groups, referenced_groups = set(), set()
    prefix = re.escape(deploy['image_prefix'])
    for ref in refs:
        match = re.fullmatch(prefix + r'(?:-pg-infra)?:([a-f0-9]{40})', ref)
        if match:referenced_groups.add(match[1])
        elif REVISION.fullmatch(ref):referenced_groups.add(ref)
    for row in [*rows, *hints]:
        v = row['identity'];rev = v['image'].rsplit(':', 1)[1]
        own_refs = {v['image'], rev, v['manifestDigest'], v['configDigest']}
        own_refs.add(v['image'].rsplit(':', 1)[0] + '@' + v['manifestDigest'])
        if row['stageId'] in c['pinnedStageIds']:pinned_groups.add(rev)
        if own_refs & refs:referenced_groups.add(rev)
    parents = {r['identity']['manifestDigest']: r['identity']['image'].rsplit(':', 1)[1] for r in rows if r['identity']['role'] == 'gateway'}
    for row in rows:
        v = row['identity'];rev = v['image'].rsplit(':', 1)[1]
        if v['role'] == 'postgres-infrastructure' and rev in retained | pinned_groups | referenced_groups and v['parentDigest'] in parents:
            referenced_groups.add(parents[v['parentDigest']])
    # A reference/pin to either member keeps its business/infrastructure group.
    for row in rows:
        v = row['identity'];rev = v['image'].rsplit(':', 1)[1]
        reason = 'retained_revision' if rev in retained else 'pinned_stage' if rev in pinned_groups else 'referenced' if rev in referenced_groups else 'no_business_stage' if rev not in revisions else None
        if reason:
            preserved.append({'stageId': row['stageId'], 'reason': reason});continue
        candidates.append(row)
    return {'contract': 'harbor-image-stage-retention-v1', 'configSha256': sha(read(CONFIG)), 'deployConfigSha256': sha(deploy_raw), 'referencesSha256': ref_digest, 'retainedRevisions': sorted(retained | pinned_groups | referenced_groups), 'candidates': candidates, 'preserved': sorted(preserved, key=lambda r: r['stageId']), 'dockerImagesRemoved': False, 'businessContainersTouched': False}


def state_root():
    p = ROOT / '.retention';private_directory(p)
    for name in ['plans', 'quarantine']:
        private_directory(p / name)
    return p


def save_plan(plan):
    raw = body(plan);need(len(raw) <= PLAN_BYTES, 'plan_budget')
    digest = sha(raw);p = state_root() / 'plans' / (digest + '.json')
    if os.path.lexists(p):need(read(p, limit=PLAN_BYTES) == raw, 'plan_collision')
    else:atomic(p, plan)
    return {'planSha256': digest, 'plan': plan, 'applied': False}


def apply(c, plan_sha, hook=lambda _: None):
    need(isinstance(plan_sha, str) and SHA.fullmatch(plan_sha), 'plan_digest')
    root = state_root();plan_raw = read(root / 'plans' / (plan_sha + '.json'), limit=PLAN_BYTES);need(sha(plan_raw) == plan_sha, 'plan_digest')
    plan = json.loads(plan_raw);journal_path = root / 'active.json';raw = read(journal_path, optional=True)
    journal = None if raw is None else json.loads(raw)
    need(journal is None or journal.get('phase') == 'complete' or journal.get('planSha256') == plan_sha, 'unfinished_plan')
    deploy = json.loads(read(DEPLOY_CONFIG));need(deploy.get('image_staging_enabled', False) is False, 'staging_must_be_disabled')
    if journal is None or journal.get('planSha256') != plan_sha:
        need(make_plan(c) == plan, 'plan_changed')
        journal = {'planSha256': plan_sha, 'phase': 'applying', 'cursor': 0, 'moving': False, 'deleting': False}
        atomic(journal_path, journal)
    need(journal.get('phase') in ['applying', 'complete'], 'journal')
    quarantine = root / 'quarantine' / plan_sha;private_directory(quarantine)
    for row in plan['candidates'][journal['cursor']:]:
        need(sha(read(CONFIG)) == plan['configSha256'] and sha(read(DEPLOY_CONFIG)) == plan['deployConfigSha256'] and references()[1] == plan['referencesSha256'], 'references_changed')
        identifier = row['stageId'];need(SHA.fullmatch(identifier), 'stage_id')
        source, target = ROOT / identifier, quarantine / identifier
        if not journal['moving']:
            tree(source, expected=row['witness']);need(not os.path.lexists(target), 'quarantine_collision')
            journal['moving'] = True;atomic(journal_path, journal);hook('move-intent')
        if os.path.lexists(source):
            need(not os.path.lexists(target) and not journal['deleting'], 'duplicate_stage')
            tree(source, expected=row['witness']);rename(source, target);hook('moved')
        if not journal['deleting']:
            tree(target, expected=row['witness']);journal['deleting'] = True;atomic(journal_path, journal)
        if os.path.lexists(target):
            remaining = tree(target, allow_missing=True, expected=row['witness'])
            for name in sorted(remaining['files']):
                need(identity(target / name) == row['witness']['files'][name], 'file_changed')
                (target / name).unlink();sync(target);hook('unlinked')
            if remaining['emptyDirectory'] is not None:
                (target / 'empty-docker-config').rmdir();sync(target)
            target.rmdir();sync(quarantine)
        journal.update(cursor=journal['cursor'] + 1, moving=False, deleting=False);atomic(journal_path, journal)
    journal['phase'] = 'complete';atomic(journal_path, journal)
    need(not list(quarantine.iterdir()), 'quarantine_unknown');quarantine.rmdir();sync(quarantine.parent)
    return {'planSha256': plan_sha, 'applied': True, 'removedStages': len(plan['candidates']), 'dockerImagesRemoved': False, 'businessContainersTouched': False}


def run(action='plan', plan_sha=None):
    require_root();c = configuration()
    if c is None or not c['enabled']:
        return {'enabled': False, 'applied': False}
    with locks():
        if action == 'apply':return apply(c, plan_sha)
        need(action == 'plan', 'action')
        active = read(ROOT / '.retention' / 'active.json', optional=True)
        need(active is None or json.loads(active).get('phase') == 'complete', 'unfinished_plan')
        return save_plan(make_plan(c))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['plan', 'apply'], default='plan', nargs='?')
    parser.add_argument('--plan-sha256');args = parser.parse_args()
    try:
        print(json.dumps(run(args.action, args.plan_sha256), sort_keys=True))
    except BaseException:
        raise SystemExit('image_stage_retention_failed_preserved')
