"""Poll the owner-authorized read-only Dragon Gmail connection for tracked applications."""
import datetime as dt
import email.utils
import html
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.request import Request

sys.path.insert(0, os.environ["MOSAIC_MAIL_BRIDGE"])
import collector

here = Path(__file__).resolve().parent
def mosaic(action, data=None):
    result = subprocess.run([os.environ.get("MOSAIC_NODE","node"),here/"sync.mjs",action],
                            input=json.dumps(data),text=True,capture_output=True)
    if result.returncode: raise RuntimeError("Mosaic state operation failed: "+action)
    return json.loads(result.stdout) if action=="manifest" else None

def search(names, since):
    token = ""
    seen = set()
    while True:
        payload = json.dumps({"page":token,"companies":names,"since":since}).encode()
        gate = json.loads((collector.ROOT/"local.json").read_text())["bridge"]
        request = Request("http://127.0.0.1:5678/webhook/mosaic-application-mail-search", data=payload,
                          headers={"Content-Type":"application/json","X-Mail-Reader":gate})
        with collector.LOCAL.open(request,timeout=130) as response: page=json.load(response)
        if not isinstance(page,dict) or ("messages" not in page and "nextPageToken" not in page and page.get("resultSizeEstimate") != 0 and page != {}):
            raise RuntimeError("Invalid Gmail search response")
        yield from page.get("messages",[])
        token=page.get("nextPageToken")
        if not token: break
        if token in seen: raise RuntimeError("Repeated search cursor")
        seen.add(token)

def checked(op,ids):
    rows=collector.fetch(op,ids=ids)
    if len(rows)!=len(ids) or {r["id"] for r in rows}!=set(ids):
        raise RuntimeError("Incomplete Gmail batch")
    return [r for r in rows if r["status"]==200]

def metadata(message, config):
    headers={}
    for h in message["payload"].get("headers",[]): headers.setdefault(h["name"].lower(),[]).append(h["value"])
    get=lambda k: " ".join(headers.get(k,[]))
    labels=message.get("labelIds",[])
    if {"DRAFT","SENT","SPAM"}.intersection(labels): return
    subject=get("subject")
    if re.search(r'(?i)verification code|security code|one.time (code|password)|job alert|digest|new jobs|newsletter',subject):return
    domain=email.utils.parseaddr(get("from"))[1].lower().rpartition("@")[-1]
    auth=next((h for h in headers.get("authentication-results",[]) if h.lstrip().lower().startswith("mx.google.com;")),"")
    match=re.search(r'\bdmarc=pass\b[^;]*?\bheader\.from=([^;\s]+)',auth,re.I)
    recipients={a.lower() for _,a in email.utils.getaddresses(headers.get("to",[])+headers.get("cc",[]))}
    if not domain or not match or match[1].lower()!=domain or not recipients.intersection(config["recipients"]): return
    known=any(domain==d or domain.endswith("."+d) for d in config["domains"])
    if not known and not re.search(r'interview|application|offer letter|your start date|thank you for applying',subject,re.I):return
    return {"id":message["id"],"thread":message["threadId"],"date":dt.datetime.fromtimestamp(int(message["internalDate"])/1000,dt.timezone.utc).date().isoformat(),
            "receivedAt":dt.datetime.fromtimestamp(int(message["internalDate"])/1000,dt.timezone.utc).isoformat(),
            "from":get("from"),"domain":domain,"details":known,"authenticated":True,"recipient":True,"subject":html.unescape(subject),"text":html.unescape(message.get("snippet",""))}

def main():
    cfg=mosaic("manifest")
    if collector.fetch("profile").get("emailAddress","").lower()!=cfg["mailbox"].lower():
        raise RuntimeError("The connected Gmail account differs from the application mailbox")
    now=dt.datetime.now(dt.timezone.utc)
    start=now.isoformat()
    mosaic("start",{"at":start})
    names=[n for n in cfg["companies"] if n and len(n)<=80]
    if names:
        since=dt.datetime.fromisoformat(cfg["first"]).replace(tzinfo=dt.timezone.utc)
        if cfg.get("lastSuccess") and cfg["signature"]==cfg.get("previous") and "--backfill" not in sys.argv:
            since=max(since,dt.datetime.fromisoformat(cfg["lastSuccess"])-dt.timedelta(days=2))
        since=int(since.timestamp())-1
        messages={}
        for offset in range(0,len(names),12):
            for row in search(names[offset:offset+12],since):
                messages.setdefault(row["threadId"],set()).add(row["id"])
        print(f"Search returned {len(messages)} candidate threads.",flush=True)
        threads=sorted(messages)
        for offset in range(0,len(threads),30):
            records=[]
            for row in checked("threads",threads[offset:offset+30]):
                if row["body"].get("id")!=row["id"]:raise RuntimeError("Unexpected thread")
                for msg in row["body"].get("messages",[]):
                    if msg["id"] in messages[row["id"]]:
                        m=metadata(msg,cfg)
                        if m:records.append(m)
            for pos in range(0,len(records),15):
                batch=records[pos:pos+15]
                ids=[m["id"] for m in batch if m["details"]]
                details={r["id"]:r["body"].get("text","") for r in checked("details",ids)} if ids else {}
                for m in batch:
                    if details.get(m["id"]):m["text"]=html.unescape(details[m["id"]])
                mosaic("batch",batch)
            if offset%150==0: print(f"Checked {min(offset+30,len(threads))} of {len(threads)} threads.",flush=True)
    mosaic("success",{"at":start,"signature":cfg["signature"]})
    print("Hiring mail check complete.",flush=True)
if __name__=="__main__":
    try: main()
    except Exception as error:
        try: mosaic("error",{})
        except Exception: pass
        print("Hiring mail check incomplete:",type(error).__name__, str(error)[:140],file=sys.stderr)
        sys.exit(1)
