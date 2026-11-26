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
  let count = 0, failPR = false, loseAck = false;
  const mockFetch = async (url, options = {}) => {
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
  const env={GITHUB_TOKEN:"unit-test-token",WEBHOOK_SECRET:"unit-test-secret"};
  const pending=[];
  async function send(payload,overrides={}) {
    const req=new Request("https://bridge.example/",{method:"POST",body:typeof payload==="string"?payload:JSON.stringify(payload)});
    const response=await context.worker.fetch(req,{...env,...overrides},{waitUntil:p=>pending.push(p)});
    await Promise.all(pending);
    return {status:response.status,body:await response.json()};
  }
  const payload={secret:env.WEBHOOK_SECRET,ticker:"nasdaq:NVDA",direction:"LONG",price:180,
    timestamp:"2026-11-26T22:45:00Z",strategy:"SWING_RETEST",timeframe:"5",test:true};
  return {send,payload,refs,trees,pulls,logs,context,env,setFail:v=>failPR=v,setLost:v=>loseAck=v};
}
async function test(name,fn) {await fn();report.push({name,status:"PASS"});}
await test("Unauthorized requests create no records",async()=>{
 const h=harness(),r=await h.send({...h.payload,secret:"wrong"});assert.equal(r.status,401);assert.equal(h.refs.size,1);
});
await test("Missing configured credentials fail closed",async()=>{
 const h=harness();assert.equal((await h.send(h.payload,{WEBHOOK_SECRET:""})).status,500);
});
await test("Malformed and null JSON fail closed",async()=>{
 const h=harness();assert.equal((await h.send("{")).status,400);assert.equal((await h.send("null")).status,401);
});
await test("Payload byte limit includes non-ASCII bytes",async()=>{
 const h=harness();assert.equal((await h.send({...h.payload,extra:"好".repeat(6000)})).status,413);
});
await test("Reject invalid fields, traversal, naive dates and ambiguous test flag",async()=>{
 const h=harness();for(const patch of [{ticker:"../NVDA"},{ticker:".."},{price:-1},{direction:"BUY"},
 {timestamp:"2026-11-26T22:45:00"},{test:"false"},{mode:"unknown"}]){
 assert.equal((await h.send({...h.payload,...patch})).status,400);}
});
await test("Creates UTC ticker/date/time file and permanent deterministic ID",async()=>{
 const h=harness(),r=await h.send(h.payload);assert.equal(r.status,201);
 assert.match(r.body.event_id,/^evt-[a-f0-9]{64}$/);
 assert.match(r.body.signal_path,/^signals\/NASDAQ~NVDA\/2026-11-26\/224500.000Z_evt-[a-f0-9]{64}\.json$/);
 assert.equal(r.body.test,true);assert.equal(r.body.execution_allowed,false);
});
await test("Retransmission and client-ID change reuse original PR",async()=>{
 const h=harness(),a=await h.send(h.payload),b=await h.send({...h.payload,event_id:"client-retry-2"});
 assert.equal(b.body.status,"DUPLICATE");assert.equal(a.body.event_id,b.body.event_id);assert.equal(h.pulls.length,1);
});
await test("Equivalent timezone/ticker normalization is idempotent",async()=>{
 const h=harness(),a=await h.send(h.payload),b=await h.send({...h.payload,ticker:"NASDAQ:NVDA",timestamp:"2026-11-26T14:45:00-08:00"});
 assert.equal(a.body.event_id,b.body.event_id);assert.equal(h.pulls.length,1);
});
await test("Conflicting price for same semantic event returns 409",async()=>{
 const h=harness();await h.send(h.payload);assert.equal((await h.send({...h.payload,price:181})).status,409);assert.equal(h.pulls.length,1);
});
await test("Different tickers, directions and signal times create distinct events",async()=>{
 const h=harness(),ids=new Set();for(const patch of [{},{ticker:"NYSE:BRK.B"},{direction:"SHORT"},
 {timestamp:"2026-11-26T22:50:00Z"},{timeframe:"15"}])ids.add((await h.send({...h.payload,...patch})).body.event_id);
 assert.equal(ids.size,5);assert.equal(h.pulls.length,5);
});
await test("Test strategy and test source IDs cannot become live",async()=>{
 const h=harness();for(const patch of [{strategy:"TEST"},{event_id:"E2E-TEST-004"},{mode:"simulation"}]){
 const r=await h.send({...h.payload,test:false,...patch});assert.equal(r.body.test,true);
 }assert.ok(h.pulls.every(p=>p.title.startsWith("TEST_TRIGGER")&&p.body.includes("NEVER APPROVE")));
});
await test("Secrets and unknown fields never enter logs or commits",async()=>{
 const h=harness();await h.send({...h.payload,nested:{token:"private-extra"}});
 const stored=JSON.stringify([...h.trees.values()])+JSON.stringify(h.logs)+JSON.stringify(h.pulls);
 for(const privateValue of ["unit-test-secret","unit-test-token","private-extra"])assert.ok(!stored.includes(privateValue));
});
await test("Failed PR creation returns retryable 503 and retry recovers durable signal",async()=>{
 const h=harness();h.setFail(true);let r=await h.send(h.payload);assert.equal(r.status,503);assert.equal(r.body.retryable,true);
 assert.equal(h.refs.size,2);h.setFail(false);r=await h.send(h.payload);
 assert.equal(r.body.status,"RECOVERED");assert.equal(h.pulls.length,1);assert.equal(h.refs.size,2);
});
await test("Uncertain PR create response is reconciled without another PR",async()=>{
 const h=harness();h.setLost(true);const r=await h.send(h.payload);assert.equal(r.status,201);assert.equal(h.pulls.length,1);
});
await test("Concurrent identical webhooks reserve one branch and create one PR",async()=>{
 const h=harness();const results=await Promise.all(Array.from({length:5},()=>h.send(h.payload)));
 assert.ok(results.every(r=>[200,201].includes(r.status)));assert.equal(h.pulls.length,1);assert.equal(h.refs.size,2);
});
await test("Health and unsupported methods never use GitHub",async()=>{
 const h=harness();let r=await h.context.worker.fetch(new Request("https://bridge.example/"),{},{});
 assert.equal((await r.json()).execution_allowed,false);
 r=await h.context.worker.fetch(new Request("https://bridge.example/",{method:"DELETE"}),h.env,{});
 assert.equal(r.status,405);assert.equal(h.refs.size,1);
});
await test("Old and future alerts are auditable with explicit timing flags",async()=>{
 const h=harness();await h.send({...h.payload,timestamp:"2020-01-01T00:00:00Z"});
 await h.send({...h.payload,timestamp:"2099-01-01T00:00:00Z"});
 const records=[...h.trees.values()].flat().map(x=>JSON.parse(x.content));
 assert.deepEqual(new Set(records.map(r=>r.timing_flag)),new Set(["STALE_SIGNAL","FUTURE_TIMESTAMP"]));
});
export {report};
