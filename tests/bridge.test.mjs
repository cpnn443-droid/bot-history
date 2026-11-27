import fs from "node:fs/promises";
import vm from "node:vm";
import assert from "node:assert/strict";
import {webcrypto} from "node:crypto";

const source = await fs.readFile(new URL("../bridge/worker.mjs", import.meta.url), "utf8");
const report = [];
function harness() {
  const refs = new Map([["main", "base"]]);
  const commits = new Map([["base", {tree: {sha:"base-tree"}}]]);
  const trees = new Map();
  const pulls = [];
  const logs = [];
  let count = 0, failPR = false, loseAck = false, failEnqueue = false, failQuarantine = false, githubCalls = 0;
  const queued = [], quarantined = [], deliveries = [];
  const mockFetch = async (url, options = {}) => {
    githubCalls++;
    const u = new URL(url), path = decodeURIComponent(u.pathname.replace("/repos/cpnn443-droid/bot-history",""));
    const method = options.method || "GET", body = options.body ? JSON.parse(options.body) : null;
    const reply = (data, status=200) => Response.json(data,{status});
    if (!path) return reply({default_branch:"main"});
    if (path.startsWith("/git/ref/heads/")) {
      const branch=path.slice("/git/ref/heads/".length);
      return refs.has(branch) ? reply({object:{sha:refs.get(branch)}}) : reply({},404);
    }
    if (path.startsWith("/git/commits/")) return reply(commits.get(path.slice(13)));
    if (path === "/git/trees" && method === "POST") {
      const sha="tree-"+(++count); trees.set(sha,body.tree); return reply({sha},201);
    }
    if (path === "/git/commits" && method === "POST") {
      const sha="commit-"+(++count); commits.set(sha,{tree:{sha:body.tree}}); return reply({sha},201);
    }
    if (path === "/git/refs" && method === "POST") {
      const branch=body.ref.replace("refs/heads/","");
      if(refs.has(branch)) return reply({},422);
      refs.set(branch,body.sha); return reply({object:{sha:body.sha}},201);
    }
    if (path.startsWith("/contents/")) {
      const branch=u.searchParams.get("ref"), commit=commits.get(refs.get(branch));
      const entry=trees.get(commit?.tree.sha)?.find(x=>x.path===path.slice(10));
      return entry ? reply({encoding:"base64",content:Buffer.from(entry.content).toString("base64")}) : reply({},404);
    }
    if(path === "/pulls" && method === "GET") {
      const head=u.searchParams.get("head")?.replace("cpnn443-droid:","");
      return reply(pulls.filter(p=>p.head.ref===head));
    }
    if(path === "/pulls" && method === "POST") {
      if(failPR) return reply({},503);
      if(pulls.some(p=>p.head.ref===body.head)) return reply({},422);
      const pr={number:pulls.length+1,head:{ref:body.head},base:{ref:body.base},
        html_url:"https://github.com/cpnn443-droid/bot-history/pull/"+(pulls.length+1),
        created_at:new Date().toISOString(),...body};
      // Preserve the REST head/base object shape.
      pr.head={ref:body.head}; pr.base={ref:body.base}; pulls.push(pr);
      if(loseAck) {loseAck=false; throw new Error("simulated lost reply");}
      return reply(pr,201);
    }
    throw new Error("Unmocked GitHub request: "+method+" "+path);
  };
  const context = vm.createContext({
    Request,Response,TextEncoder,TextDecoder,Uint8Array,AbortSignal,crypto:webcrypto,
    atob,btoa,fetch:mockFetch,console:{log:(...a)=>logs.push(a),error:(...a)=>logs.push(a)}
  });
  vm.runInContext(source.replace("export default {","globalThis.worker = {"),context);
  const env={GITHUB_TOKEN:"unit-test-token",WEBHOOK_SECRET:"unit-test-secret",
    SIGNAL_QUEUE:{async send(signal){if(failEnqueue)throw new Error("offline");queued.push({body:JSON.parse(JSON.stringify(signal)),attempts:1});}},
    FAILED_SIGNALS:{async send(record){if(failQuarantine)throw new Error("offline");quarantined.push(record);}}};
  async function send(payload,overrides={}) {
    const req=new Request("https://bridge.example/",{method:"POST",body:typeof payload==="string"?payload:JSON.stringify(payload)});
    const response=await context.worker.fetch(req,{...env,...overrides});
    return {status:response.status,body:await response.json()};
  }
  async function drain() {
    const messages=queued.splice(0).map(item=>({...item,acked:false,retryOptions:null,
      ack(){this.acked=true;},retry(options){this.retryOptions=options;}}));
    await context.worker.queue({messages},env);
    for(const message of messages){deliveries.push(message);if(message.retryOptions)queued.push({body:message.body,attempts:message.attempts+1});}
    return messages;
  }
  async function sendAndDrain(payload,overrides={}) {const result=await send(payload,overrides);if(result.status===202)await drain();return result;}
  const payload={secret:env.WEBHOOK_SECRET,ticker:"nasdaq:NVDA",direction:"LONG",price:180,
    timestamp:"2026-11-26T22:45:00Z",strategy:"SWING_RETEST",timeframe:"5",test:true};
  return {send,sendAndDrain,drain,payload,refs,trees,pulls,logs,context,env,queued,quarantined,deliveries,
    getCalls:()=>githubCalls,setEnqueueFail:v=>failEnqueue=v,setQuarantineFail:v=>failQuarantine=v,setFail:v=>failPR=v,setLost:v=>loseAck=v};
}
async function test(name,fn) {await fn();report.push({name,status:"PASS"});}
await test("Unauthorized requests create no records",async()=>{
 const h=harness(),r=await h.sendAndDrain({...h.payload,secret:"wrong"});assert.equal(r.status,401);assert.equal(h.refs.size,1);
});
await test("Missing configured credentials fail closed",async()=>{
 const h=harness();assert.equal((await h.sendAndDrain(h.payload,{WEBHOOK_SECRET:""})).status,500);
});
await test("Malformed and null JSON fail closed",async()=>{
 const h=harness();assert.equal((await h.sendAndDrain("{")).status,400);assert.equal((await h.sendAndDrain("null")).status,401);
});
await test("Payload byte limit includes non-ASCII bytes",async()=>{
 const h=harness();assert.equal((await h.sendAndDrain({...h.payload,extra:"好".repeat(6000)})).status,413);
});
await test("Reject invalid fields, traversal, naive dates and ambiguous test flag",async()=>{
 const h=harness();for(const patch of [{ticker:"../NVDA"},{ticker:".."},{price:-1},{direction:"BUY"},
 {timestamp:"2026-11-26T22:45:00"},{test:"false"},{mode:"unknown"}]){
 assert.equal((await h.sendAndDrain({...h.payload,...patch})).status,400);}
});
await test("Creates UTC ticker/date/time file and permanent deterministic ID",async()=>{
 const h=harness(),r=await h.sendAndDrain(h.payload);assert.equal(r.status,202);
 assert.match(r.body.event_id,/^evt-[a-f0-9]{64}$/);
 assert.match(r.body.signal_path,/^signals\/NASDAQ~NVDA\/2026-11-26\/224500.000Z_evt-[a-f0-9]{64}\.json$/);
 assert.equal(r.body.test,true);assert.equal(r.body.execution_allowed,false);
});
await test("Retransmission and client-ID change reuse original PR",async()=>{
 const h=harness(),a=await h.sendAndDrain(h.payload),b=await h.sendAndDrain({...h.payload,event_id:"client-retry-2"});
 assert.equal(b.body.status,"ACCEPTED");assert.equal(a.body.event_id,b.body.event_id);assert.equal(h.pulls.length,1);
});
await test("Equivalent timezone/ticker normalization is idempotent",async()=>{
 const h=harness(),a=await h.sendAndDrain(h.payload),b=await h.sendAndDrain({...h.payload,ticker:"NASDAQ:NVDA",timestamp:"2026-11-26T14:45:00-08:00"});
 assert.equal(a.body.event_id,b.body.event_id);assert.equal(h.pulls.length,1);
});
await test("Conflicting price is quarantined without changing the original PR",async()=>{
 const h=harness();await h.sendAndDrain(h.payload);assert.equal((await h.sendAndDrain({...h.payload,price:181})).status,202);assert.equal(h.pulls.length,1);
 assert.equal(h.quarantined.length,1);assert.equal(h.quarantined[0].code,"EVENT_RECORD_CONFLICT");
});
await test("Different tickers, directions and signal times create distinct events",async()=>{
 const h=harness(),ids=new Set();for(const patch of [{},{ticker:"NYSE:BRK.B"},{direction:"SHORT"},
 {timestamp:"2026-11-26T22:50:00Z"},{timeframe:"15"}])ids.add((await h.sendAndDrain({...h.payload,...patch})).body.event_id);
 assert.equal(ids.size,5);assert.equal(h.pulls.length,5);
});
await test("Test strategy and test source IDs cannot become live",async()=>{
 const h=harness();for(const patch of [{strategy:"TEST"},{event_id:"E2E-TEST-004"},{mode:"simulation"}]){
 const r=await h.sendAndDrain({...h.payload,test:false,...patch});assert.equal(r.body.test,true);
 }assert.ok(h.pulls.every(p=>p.title.startsWith("TEST_TRIGGER")&&p.body.includes("NEVER APPROVE")));
});
await test("Secrets and unknown fields never enter logs or commits",async()=>{
 const h=harness();await h.sendAndDrain({...h.payload,nested:{token:"private-extra"}});
 const stored=JSON.stringify([...h.trees.values()])+JSON.stringify(h.logs)+JSON.stringify(h.pulls);
 for(const privateValue of ["unit-test-secret","unit-test-token","private-extra"])assert.ok(!stored.includes(privateValue));
});
await test("GitHub outage retries the durable message and recovers without a webhook replay",async()=>{
 const h=harness();h.setFail(true);const r=await h.sendAndDrain(h.payload);assert.equal(r.status,202);
 assert.equal(h.refs.size,2);assert.equal(h.queued.length,1);assert.equal(h.deliveries[0].acked,false);
 assert.equal(h.deliveries[0].retryOptions.delaySeconds,15);h.setFail(false);await h.drain();
 assert.equal(h.pulls.length,1);assert.equal(h.refs.size,2);assert.equal(h.queued.length,0);assert.equal(h.deliveries.at(-1).acked,true);
});
await test("Uncertain PR create response is reconciled without another PR",async()=>{
 const h=harness();h.setLost(true);const r=await h.sendAndDrain(h.payload);assert.equal(r.status,202);assert.equal(h.pulls.length,1);
});
await test("Concurrent identical webhooks reserve one branch and create one PR",async()=>{
 const h=harness();const results=await Promise.all(Array.from({length:5},()=>h.sendAndDrain(h.payload)));
 assert.ok(results.every(r=>[202].includes(r.status)));assert.equal(h.pulls.length,1);assert.equal(h.refs.size,2);
});
await test("Health and unsupported methods never use GitHub",async()=>{
 const h=harness();let r=await h.context.worker.fetch(new Request("https://bridge.example/"),{},{});
 assert.equal((await r.json()).execution_allowed,false);
 r=await h.context.worker.fetch(new Request("https://bridge.example/",{method:"DELETE"}),h.env,{});
 assert.equal(r.status,405);assert.equal(h.refs.size,1);
});
await test("Old and future alerts are auditable with explicit timing flags",async()=>{
 const h=harness();await h.sendAndDrain({...h.payload,timestamp:"2020-01-01T00:00:00Z"});
 await h.sendAndDrain({...h.payload,timestamp:"2099-01-01T00:00:00Z"});
 const records=[...h.trees.values()].flat().map(x=>JSON.parse(x.content));
 assert.deepEqual(new Set(records.map(r=>r.timing_flag)),new Set(["STALE_SIGNAL","FUTURE_TIMESTAMP"]));
});
await test("Webhook acknowledges durable acceptance before any GitHub request",async()=>{
 const h=harness(),r=await h.send(h.payload);assert.equal(r.status,202);assert.equal(r.body.status,"ACCEPTED");
 assert.equal(h.getCalls(),0);assert.equal(h.queued.length,1);assert.equal(h.pulls.length,0);
 await h.drain();assert.equal(h.pulls.length,1);assert.equal(h.deliveries[0].acked,true);
});
await test("Queue write failure returns 503 and missing binding fails closed",async()=>{
 const h=harness();h.setEnqueueFail(true);const r=await h.send(h.payload);assert.equal(r.status,503);assert.equal(r.body.retryable,true);
 assert.equal(h.queued.length,0);assert.equal(h.getCalls(),0);
 assert.equal((await h.send(h.payload,{SIGNAL_QUEUE:null})).status,500);
});
await test("Untrusted queue safety assertions cannot become a live signal",async()=>{
 const h=harness();await h.send(h.payload);h.queued[0].body.execution_allowed=true;await h.drain();
 assert.equal(h.pulls.length,0);assert.equal(h.quarantined.length,1);assert.equal(h.deliveries[0].acked,true);
});
await test("Quarantine failure retains the message for retry",async()=>{
 const h=harness();await h.sendAndDrain(h.payload);h.setQuarantineFail(true);await h.sendAndDrain({...h.payload,price:181});
 assert.equal(h.queued.length,1);assert.equal(h.deliveries.at(-1).acked,false);h.setQuarantineFail(false);await h.drain();
 assert.equal(h.queued.length,0);assert.equal(h.quarantined.length,1);assert.equal(h.pulls.length,1);
});
await test("No success response is released until the durable queue write resolves",async()=>{
 const h=harness();let release,entered,finished=false;
 const stored=new Promise(resolve=>release=resolve),started=new Promise(resolve=>entered=resolve);
 const response=h.send(h.payload,{SIGNAL_QUEUE:{async send(){entered();await stored;}}}).then(r=>{finished=true;return r;});
 await started;assert.equal(finished,false);assert.equal(h.getCalls(),0);release();
 assert.equal((await response).status,202);
});
export {report};
