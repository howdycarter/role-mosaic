"""Install the owner's recurring read-only Mosaic mail poll on this systemd host."""
import argparse
from pathlib import Path
import subprocess

parser=argparse.ArgumentParser()
for name in ("workspace","bridge","node"):
    parser.add_argument("--"+name,type=Path,required=True)
args=parser.parse_args()
def quoted(p):
    s=str(p.resolve(strict=True))
    if any(c in s for c in ('\n','\r','"','%', '\\')): raise ValueError("Unsupported service path")
    return '"'+s+'"'
root=Path(__file__).resolve().parent
unit_dir=Path.home()/".config/systemd/user"
unit_dir.mkdir(parents=True,exist_ok=True)
service=f"""[Unit]
Description=Check Mosaic application receipts and hiring outcomes
After=network-online.target
[Service]
Type=oneshot
UMask=0077
Environment=ROLEMOSAIC_HOME={quoted(args.workspace)}
Environment=MOSAIC_MAIL_BRIDGE={quoted(args.bridge)}
Environment=MOSAIC_NODE={quoted(args.node)}
ExecStart=/usr/bin/python3 -B {quoted(root/"poll.py")}
TimeoutStartSec=45min
NoNewPrivileges=true
"""
# Quote complete assignments for paths containing spaces.
for name in ("ROLEMOSAIC_HOME","MOSAIC_MAIL_BRIDGE","MOSAIC_NODE"):
    service=service.replace("Environment="+name+'="','Environment="'+name+'=')
timer="""[Unit]
Description=Check Mosaic hiring mail every thirty minutes
[Timer]
OnCalendar=*-*-* *:00,30:00
Persistent=true
[Install]
WantedBy=timers.target
"""
for ext,contents in (("service",service),("timer",timer)):
    path=unit_dir/("mosaic-hiring-mail."+ext)
    temp=path.with_suffix("."+ext+".tmp")
    temp.write_text(contents)
    temp.replace(path)
subprocess.run(["systemctl","--user","daemon-reload"],check=True)
subprocess.run(["systemctl","--user","enable","--now","mosaic-hiring-mail.timer"],check=True)
