"""Shared persistence and errors; compatible with Python 3.6."""
from contextlib import contextmanager
import json
import os
import tempfile


class AgentError(Exception):
    def __init__(self, code, message, *, path_boundary=None):
        super().__init__(message)
        self.code = code
        self.path_boundary = path_boundary


def _sync_parent_directory(path):
    """Best-effort durability of the rename's directory entry.

    os.replace makes the new name visible, but after a power loss the entry
    itself needs a parent-directory fsync to be durable. Filesystems that
    cannot open or fsync a directory (special mounts) fail silently -- on a
    normal Linux filesystem the sync applies.
    """
    try:
        descriptor = os.open(str(path.parent), os.O_RDONLY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
    except OSError:
        pass


@contextmanager
def _publication(root, *paths):
    if root is None:
        yield
    else:
        import ledger
        with ledger.state_change(root, *paths):
            yield


def atomic_json(path, value, *, overwrite=True, state_root=None):
    # Crash leftovers belong to the same record as the destination. Meter
    # both names, but leave serialization and the file fsync outside flock.
    payload = json.dumps(value, ensure_ascii=True, sort_keys=True)
    descriptor, temporary = tempfile.mkstemp(prefix='.pending-', dir=str(path.parent))
    try:
        with os.fdopen(descriptor, 'w') as stream:
            with _publication(state_root, temporary):
                stream.write(payload)
                stream.flush()
            os.fsync(stream.fileno())
        with _publication(state_root, temporary, path):
            if overwrite:
                os.replace(temporary, str(path))
            else:
                os.link(temporary, str(path))
        _sync_parent_directory(path)
    finally:
        if os.path.exists(temporary):
            with _publication(state_root, temporary):
                os.unlink(temporary)


def read_json(path):
    with path.open('r') as stream:
        return json.load(stream)
