"""Runs under isolated Python on the SSH host. Only stdin carries file data."""
import base64
import json
import os
import shutil
import sys
import tempfile
import uuid
import zipfile
import zlib

root, marker, count = sys.argv[1:]
os.chdir(base64.b64decode(root).decode("utf-8"))
if not os.path.isfile(marker) or os.path.islink(marker):
    sys.exit(1)


def publish(archive, entry):
    parts = entry.filename.split("/")
    folder = "."
    for part in parts[:-1]:
        folder = os.path.join(folder, part)
        os.makedirs(folder, exist_ok=True)
        if os.path.islink(folder):
            raise OSError("symlink in destination")
    target = os.path.join(folder, parts[-1])
    tmp = os.path.join(folder, uuid.uuid4().hex + ".devsync-uploading")
    with archive.open(entry) as source:
        dest = open(tmp, "xb")
        try:
            with dest:
                shutil.copyfileobj(source, dest)
            os.replace(tmp, target)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)


with tempfile.TemporaryFile() as payload:
    print("READY", flush=True)
    shutil.copyfileobj(sys.stdin.buffer, payload)
    with zipfile.ZipFile(payload) as archive:
        entries = archive.infolist()
        if len(entries) != int(count) or archive.testzip() is not None:
            sys.exit(2)
        for entry in entries:
            if "\\" in entry.filename or any(p in ("", ".", "..") for p in entry.filename.split("/")):
                sys.exit(2)
        failures = []
        for index, entry in enumerate(entries):
            try:
                publish(archive, entry)
            except OSError:
                failures.append(index)
        print(json.dumps(failures), flush=True)
