"""Public payload equality and local HTTP transport identity, never time matching."""
from __future__ import annotations
from collections import defaultdict
import hashlib
import json
import time
from integrations.v015.public_evidence import public_evidence

REQUEST_FIELDS=("model","messages","system","input","instructions","tools","tool_choice","temperature","top_p","max_tokens","max_completion_tokens","max_output_tokens","stream")
PUBLIC_RESPONSE_HEADERS={"request-id","x-request-id","x-ms-request-id","x-amzn-requestid","traceparent"}

def request_digest(payload):
    projected={key:public_evidence(payload[key]) for key in REQUEST_FIELDS if key in payload}
    canonical=json.dumps(projected,sort_keys=True,separators=(",",":"),ensure_ascii=False,allow_nan=False)
    return hashlib.sha256(canonical.encode()).hexdigest()

def correlate_requests(hooks,forwarded):
    """Only unique one-to-one equality yields a link; duplicates stay ambiguous."""
    h=defaultdict(list); f=defaultdict(list)
    for index,row in enumerate(hooks): h[request_digest(row["request"])].append((index,row))
    for index,row in enumerate(forwarded): f[row["hook_payload_sha256"]].append((index,row))
    result=[]
    for digest,rows in h.items():
        matches=f[digest]
        for index,row in rows:
            unique=len(rows)==1 and len(matches)==1
            result.append({"hook_index":index,"request_sequence":row.get("request_sequence"),"payload_sha256":digest,"status":"unique" if unique else "ambiguous" if matches else "unknown","local_request_id":matches[0][1]["local_request_id"] if unique else None})
    return result

class CorrelatedConnection:
    """Delegate body/stream handling unchanged; record only getresponse facts."""
    def __init__(self,connection,row,lock): self.connection,self.row,self.lock=connection,row,lock
    def __getattr__(self,name): return getattr(self.connection,name)
    def getresponse(self,*args,**kwargs):
        with self.lock: self.row["getresponse_start_ns"]=time.monotonic_ns()
        try:
            response=self.connection.getresponse(*args,**kwargs)
        except BaseException as error:
            with self.lock:
                self.row.update(response_state="error",response_error_type=type(error).__name__)
            raise
        with self.lock:
            self.row.update(response_state="headers_received",response_status=response.status,response_headers={name.lower():value for name,value in response.getheaders() if name.lower() in PUBLIC_RESPONSE_HEADERS},response_headers_ns=time.monotonic_ns())
        return response
