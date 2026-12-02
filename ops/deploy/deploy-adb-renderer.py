"""Install/refresh the local adb screenshot renderer sidecar on production."""
from __future__ import annotations

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib import remote  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
REMOTE_DIR = "/opt/iframe-host/ops/adb-renderer"
UNIT = "iframe-host-adb-renderer.service"


def main() -> int:
    client = remote.connect()
    try:
        code, out, err = remote.run(client, f"install -d -m 755 {REMOTE_DIR}")
        if code:
            print(err or out, file=sys.stderr)
            return code
        sftp = client.open_sftp()
        try:
            sftp.put(str(ROOT / "ops/adb-renderer/adb-renderer.js"), REMOTE_DIR + "/adb-renderer.js")
            sftp.put(str(ROOT / f"ops/deploy/{UNIT}"), "/etc/systemd/system/" + UNIT)
        finally:
            sftp.close()

        commands = [
            "chmod 644 /opt/iframe-host/ops/adb-renderer/adb-renderer.js",
            "chmod 644 /etc/systemd/system/" + UNIT,
            "systemctl daemon-reload",
            f"systemctl enable --now {UNIT}",
            f"systemctl restart {UNIT}",
        ]
        for command in commands:
            code, out, err = remote.run(client, command)
            if code:
                print(f"FAILED: {command}\n{out}{err}", file=sys.stderr)
                return code
        time.sleep(2)
        code, out, err = remote.run(client, f"systemctl is-active {UNIT}; curl -s --max-time 10 http://127.0.0.1:18090/health")
        print(out or err)
        return code
    finally:
        client.close()


if __name__ == "__main__":
    raise SystemExit(main())
