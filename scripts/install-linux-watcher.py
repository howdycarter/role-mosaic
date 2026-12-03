"""Install or update Mosaic's public board watcher as a user systemd service."""
import argparse
import os
from pathlib import Path
import subprocess
import tempfile

parser = argparse.ArgumentParser()
parser.add_argument("--workspace", required=True, type=Path)
parser.add_argument("--node", required=True, type=Path)
args = parser.parse_args()
repo = Path(__file__).resolve().parents[1]
workspace = args.workspace.resolve(strict=True)
node = args.node.resolve(strict=True)
if not (workspace / "search.json").is_file() or not (workspace / "connections.json").is_file():
    parser.error("Choose an initialized Mosaic workspace")
subprocess.run([node, "--input-type=module", "-e", "import {DatabaseSync} from 'node:sqlite'; new DatabaseSync(':memory:').close()"], check=True)

def quote(value):
    value = str(value)
    if any(c in value for c in '\n\r\x00'):
        raise ValueError("Invalid service path")
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%") + '"'

unit = "role-mosaic-watcher.service"
unit_dir = Path.home() / ".config/systemd/user"
unit_dir.mkdir(parents=True, exist_ok=True)
content = f"""[Unit]
Description=Watch configured public employer boards for new eligible jobs
After=network-online.target

[Service]
Type=simple
UMask=0077
NoNewPrivileges=true
Environment={quote('ROLEMOSAIC_HOME=' + str(workspace))}
ExecStart={quote(node)} {quote(repo / 'rebuild/src/watcher.js')}
Restart=on-failure
RestartSec=10
TimeoutStopSec=30

[Install]
WantedBy=default.target
"""
with tempfile.NamedTemporaryFile(mode="w", dir=unit_dir, delete=False) as tmp:
    tmp.write(content)
os.replace(tmp.name, unit_dir / unit)
subprocess.run(["systemctl", "--user", "daemon-reload"], check=True)
subprocess.run(["systemctl", "--user", "enable", unit], check=True)
subprocess.run(["systemctl", "--user", "restart", unit], check=True)
