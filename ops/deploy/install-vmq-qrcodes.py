"""Install the standalone VMQ fixed-QR admin pages.

The upstream VMQ Suite static export ships /vmq/dashboard, /vmq/settings and
friends, but its dynamic /vmq/qrcodes/[type] routes are not exported. Nginx
therefore returns 404 for the WeChat/Alipay QR menu entries. This script copies
one self-contained page to the four paths used by the menu and the "create"
button, without touching the VMQ Java service or its database.
"""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "ops" / "lib"))
from remote import connect, run

SOURCE = ROOT / "ops" / "vmq" / "qrcodes.html"
TARGETS = [
    "/opt/iframe-host/vmq-runtime/web/vmq/qrcodes/alipay.html",
    "/opt/iframe-host/vmq-runtime/web/vmq/qrcodes/wechat.html",
    "/opt/iframe-host/vmq-runtime/web/vmq/qrcodes/new/alipay.html",
    "/opt/iframe-host/vmq-runtime/web/vmq/qrcodes/new/wechat.html",
]


def main() -> int:
    if not SOURCE.is_file():
        print(f"missing source: {SOURCE}", file=sys.stderr)
        return 1
    client = connect()
    try:
        code, out, err = run(client, "mkdir -p /opt/iframe-host/vmq-runtime/web/vmq/qrcodes/new")
        if code:
            print(err or out, file=sys.stderr)
            return code
        sftp = client.open_sftp()
        try:
            for target in TARGETS:
                sftp.put(str(SOURCE), target)
        finally:
            sftp.close()
        code, out, err = run(
            client,
            "chown root:root /opt/iframe-host/vmq-runtime/web/vmq/qrcodes/*.html /opt/iframe-host/vmq-runtime/web/vmq/qrcodes/new/*.html && "
            "chmod 644 /opt/iframe-host/vmq-runtime/web/vmq/qrcodes/*.html /opt/iframe-host/vmq-runtime/web/vmq/qrcodes/new/*.html && "
            "ls -l /opt/iframe-host/vmq-runtime/web/vmq/qrcodes /opt/iframe-host/vmq-runtime/web/vmq/qrcodes/new",
        )
        print(out or err, end="")
        return code
    finally:
        client.close()


if __name__ == "__main__":
    raise SystemExit(main())
