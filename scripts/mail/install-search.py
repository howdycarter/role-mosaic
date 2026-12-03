"""Install Mosaic's fixed Gmail search on a Dragon host with the owner reader installed."""
import importlib.util
import json
import os
from pathlib import Path
import uuid
from urllib.request import Request

bridge_dir = Path(os.environ["MOSAIC_MAIL_BRIDGE"])
spec = importlib.util.spec_from_file_location("owner_reader_setup", bridge_dir / "prepare_bridge.py")
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)
name = "Mosaic — application mail search"
route = "mosaic-application-mail-search"
prepare = """
const {since, companies, page} = $input.first().json.body;
if (!Number.isSafeInteger(since) || since <= 0 || since > Date.now()/1000 ||
    !Array.isArray(companies) || companies.length < 1 || companies.length > 15 ||
    !companies.every(c => typeof c === 'string' && /^[\\p{L}\\p{N}][\\p{L}\\p{N} .&'-]{0,79}$/u.test(c)) ||
    typeof page !== 'string' || page.length > 2048) throw Error('Invalid search');
const names = companies.map(c => '"'+c+'"').join(' ');
const terms = '{application applying applied candidacy candidate interview screen recruiter recruiting hiring offer onboarding "start date" "join our team" "meeting with" "speaking with" "next steps" "your availability" from:ashbyhq.com from:greenhouse-mail.io from:lever.co from:gem.com}';
const query = 'in:anywhere after:'+since+' {'+names+'} '+terms;
const params = [['q',query],['includeSpamTrash','true'],['maxResults','500'],['fields','messages(id,threadId),nextPageToken,resultSizeEstimate'],['pageToken',page]];
return [{json:{url:'https://gmail.googleapis.com/gmail/v1/users/me/messages?'+params.map(([k,v])=>k+'='+encodeURIComponent(v)).join('&')}}];
"""
def main():
    client = bridge.setup.LocalN8n()
    owner_id = json.loads((bridge_dir / "local.json").read_text())["workflow"]
    owner = client.request("workflows/" + owner_id)
    if not owner["active"] or owner["name"] != bridge.WF_NAME:
        raise RuntimeError("Verify the active owner mail reader")
    source = {n["name"]: n for n in owner["nodes"]}
    hook_auth = source["Private host collector"]["credentials"]
    gmail = source["Read Gmail metadata"]["credentials"]
    node = bridge.node
    hook = node("Private search", "webhook", 0, {"httpMethod":"POST","path":route,"responseMode":"lastNode","authentication":"headerAuth","options":{}}, 2, webhookId=str(uuid.uuid5(uuid.NAMESPACE_URL,route)),credentials=hook_auth)
    build = node("Build hiring search", "code", 220, {"jsCode":prepare}, 2)
    get = node("List matching message IDs", "httpRequest", 440, source["Read Gmail metadata"]["parameters"], 4.2, credentials=gmail)
    get["parameters"] = dict(get["parameters"], options=dict(get["parameters"]["options"], response={"response":{"responseFormat":"json"}}))
    nodes = [hook, build, get]
    edges = {a["name"]:{"main":[[{"node":b["name"],"type":"main","index":0}]]} for a,b in zip(nodes,nodes[1:])}
    workflow = {"name":name,"nodes":nodes,"connections":edges,"settings":{k:v for k,v in owner["settings"].items() if k in ("timezone","executionOrder","saveDataSuccessExecution","saveDataErrorExecution","saveManualExecutions","saveExecutionProgress","executionTimeout")}}
    matches = [w for w in client.request("workflows") if w["name"] == name]
    if len(matches)>1: raise RuntimeError("Multiple Mosaic mail workflows")
    if matches:
        current=client.request("workflows/"+matches[0]["id"])
        if current["nodes"]==nodes and current["active"]: return
        payload=json.dumps(dict(workflow,versionId=current["versionId"])).encode()
        req=Request(bridge.setup.N8N+"/rest/workflows/"+current["id"],data=payload,method="PATCH",headers={"Content-Type":"application/json","Origin":bridge.setup.N8N})
        with client.opener.open(req,timeout=30) as resp: draft=json.load(resp)["data"]
    else:
        draft=client.request("workflows",workflow)
    client.request("workflows/"+draft["id"]+"/activate",{"versionId":draft["versionId"]})
    print("Mosaic hiring search active.")
if __name__=="__main__": main()
