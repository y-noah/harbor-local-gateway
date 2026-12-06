#!/usr/bin/python3 -I
"""固定 SSH 接收入口；只交给密文 receiver，不提供恢复或部署权限。"""
import importlib.util
import fcntl
from contextlib import contextmanager
import json
import os
from pathlib import Path
import stat
import sys

WRAPPER = Path('/usr/local/lib/harbor/periodic-receive.py')
TOOLS = Path('/opt/harbor-storage-tools')
NODE = TOOLS / 'node/bin/node'
ENTRY = TOOLS / 'app/storage-periodic-transfer.mjs'
INSTALLER = TOOLS / 'app/ci/storage-recovery/install-tools.py'
LOCK = Path('/run/harbor-periodic-receive.lock')
LAUNCHER = Path('/usr/local/lib/harbor/storage-recovery/tools-storage.py')
ENVIRONMENT = {'PATH': '/usr/bin:/bin', 'LANG': 'C'}


class Refused(Exception):
    pass


def invocation(arguments, uid, euid, original_command, terminal):
    if terminal or uid != euid:
        raise Refused('periodic_receive_identity')
    if uid == 0:
        if arguments != ['--root-receive']:
            raise Refused('periodic_receive_command')
        return 'root'
    if arguments or original_command != 'harbor-periodic-receive':
        raise Refused('periodic_receive_command')
    return 'ssh'


def trusted_file(path, executable=False):
    for parent in path.parents:
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise Refused('periodic_receive_tool_path')
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or
            info.st_mode & 0o6022 or not info.st_size or
            executable and not info.st_mode & 0o111):
        raise Refused('periodic_receive_tool_file')


@contextmanager
def receive_lease():
    for parent in LOCK.parents:
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise Refused('periodic_receive_lock')
    fd = os.open(LOCK, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or
                stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1):
            raise Refused('periodic_receive_lock')
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Refused('periodic_receive_busy') from None
        current = LOCK.lstat()
        if (info.st_dev, info.st_ino) != (current.st_dev, current.st_ino):
            raise Refused('periodic_receive_lock')
        # Keep one receiver for the fixed profile, including pre-frame waits.
        # exec preserves this open description; process exit releases it.
        os.set_inheritable(fd, True)
        yield
    finally:
        os.close(fd)


def legacy_tools_mode():
    """在可选launcher安装前，也须独立验证合法关闭且从未接管。"""
    def optional(path, content=False):
        parent = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
        try:
            for part in path.parent.parts[1:]:
                child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
                os.close(parent); parent = child
                info = os.fstat(parent)
                if info.st_uid != 0 or info.st_mode & 0o022: raise ValueError('tools_control_untrusted')
            before = os.stat(path.name, dir_fd=parent, follow_symlinks=False)
            if not content: return True
            fd = os.open(path.name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=parent)
            try:
                info = os.fstat(fd)
                if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o600 or
                        info.st_nlink != 1 or info.st_size > 1048576 or
                        (info.st_dev, info.st_ino) != (before.st_dev, before.st_ino)):
                    raise ValueError('tools_control_untrusted')
                raw = os.read(fd, 1048577)
                if len(raw) != info.st_size: raise ValueError('tools_control_changed')
                return raw
            finally:
                os.close(fd)
        except FileNotFoundError:
            return None
        finally:
            os.close(parent)
    try:
        if optional(Path('/var/lib/harbor-storage-tools-control/state.json')) is not None: return False
        raw = optional(Path('/etc/harbor-storage-tools-paths.json'), True)
        if raw is None: return True
        value = json.loads(raw)
        return (isinstance(value, dict) and set(value) == {'version', 'enabled'} and
                type(value['version']) is int and value['version'] == 1 and value['enabled'] is False)
    except (OSError, ValueError, TypeError):
        return False


def receive():
    for path in [NODE, ENTRY, INSTALLER]:
        trusted_file(path, executable=path == NODE)
    # Reuse the installer's complete root-ownership/link/mode verification.
    # Its own file and ancestors are trusted before loading any Python code.
    spec = importlib.util.spec_from_file_location('harbor_installed_tools', INSTALLER)
    installer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(installer)
    installer.verify_tool_tree(TOOLS)
    os.chdir('/')
    if os.path.lexists(LAUNCHER):
        trusted_file(LAUNCHER)
        os.execve('/usr/bin/python3', ['/usr/bin/python3', '-I', '-B', str(LAUNCHER), 'run', '--',
                                    str(NODE), str(ENTRY), 'receive'], ENVIRONMENT)
    else:
        if not legacy_tools_mode():
            raise Refused('tools_storage_launcher_missing')
        os.execve(str(NODE), [str(NODE), str(ENTRY), 'receive'], ENVIRONMENT)


def main():
    if sys.platform != 'linux' or Path(__file__) != WRAPPER:
        raise Refused('periodic_receive_fixed_entry')
    mode = invocation(sys.argv[1:], os.getuid(), os.geteuid(),
                      os.environ.get('SSH_ORIGINAL_COMMAND'),
                      any(os.isatty(fd) for fd in (0, 1, 2)))
    trusted_file(WRAPPER)
    os.umask(0o077)
    if mode == 'root':
        with receive_lease():
            receive()
    else:
        os.chdir('/')
        os.execve('/usr/bin/sudo', ['/usr/bin/sudo', '-n', '--', '/usr/bin/python3',
                                  '-I', '-B', str(WRAPPER), '--root-receive'], ENVIRONMENT)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(json.dumps({'error': str(error) if isinstance(error, Refused) else
                          'periodic_receive_unavailable', 'deploymentAllowed': False}), file=sys.stderr)
        sys.exit(1)
