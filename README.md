# Trading alert verification

TradingView -> authenticated Cloudflare Worker -> private GitHub signal PR -> existing hosted AI Entry Verification Agent -> Slack #swing-alert.

Research notifications only. No broker orders, account access, automatic merging or real trades. The daily V5.5 research automation remains separate and unchanged.

## Files and identity

Signals are retained on their individual `alerts/<event_id>` branches:
`signals/<TICKER>/<YYYY-MM-DD>/<HHmmss.SSSZ>_<event_id>.json`.
For exchange-qualified symbols a colon becomes `~`: `NASDAQ:NVDA` -> `NASDAQ~NVDA`.
Dates and times are UTC from the signal, not local receipt time. Tickers are dynamic, uppercase and path-validated.

The Worker generates `evt-` plus the full SHA256 of compact JSON:
`["tv-bridge-v2", ticker, direction, UTC_ISO_timestamp, uppercase_strategy, uppercase_timeframe, test_boolean]`.
The client event ID is retained only as source_event_id. A retry with a different client ID still deduplicates. Changing price for the same semantic event is quarantined during background processing rather than silently changing the locked signal. HTTP 202 confirms queue acceptance, not a trade decision or a completed PR. Distinct occurrences must have their own original event timestamp; retries must retain it.

Verification history uses `verifications/<TICKER>/<YYYY-MM-DD>/<event_id>/` on that same alert branch: claim.json, decision.json and delivery.json. A claim is atomically created before processing; uncertain sends are reconciled against Slack before a retry. Retain alert branches and locked records for the audit trail. Nothing auto-merges into main.

## Worker

The deployed service is `tv-github-bridge`. Source: bridge/worker.mjs.
Keep existing GITHUB_TOKEN and WEBHOOK_SECRET in Cloudflare secret bindings. No secret belongs in this repository, sample files, URLs, logs or Slack.

POST JSON fields: secret (existing webhook credential), ticker, direction (LONG/SHORT), positive numeric price, ISO timestamp including timezone; optional event_id (source correlation), strategy, timeframe, boolean test and mode (live/simulation/test). Optional timeframe defaults UNKNOWN; this does not authorize a verifier to assume 5-minute evidence. Unknown fields are discarded. Payloads are limited to 16 KiB in actual bytes.

Test flags, test strategy labels and E2E/test source IDs remain simulated even when test=false is supplied. All stored signals have execution_allowed=false. Age >600 seconds and future timestamps >60 seconds are flagged for downstream rejection (simulated results remain WAIT).

The authenticated request validates and normalizes the signal, then awaits SIGNAL_QUEUE.send() before returning HTTP 202 ACCEPTED with the canonical event ID and signal path. Cloudflare confirms the message is written to disk before send resolves. No GitHub call runs inside this HTTP request. A queue write failure returns retryable HTTP 503; missing configuration returns 500; invalid authentication returns 401. A successful response does not mean that a PR or AI decision is ready.

The same Worker consumes tv-github-signals, constructing a complete signal commit before atomically reserving its unique branch. It verifies the existing record and opens one PR. Retries recover a missing PR, check both open and closed PRs, and reconcile uncertain PR-create replies. A message is acknowledged only after its PR is confirmed. Duplicate HTTP requests may enqueue duplicate messages; the permanent GitHub event branch and unique PR head prevent another PR or verification trigger. Conflicting prices are retained in tv-github-signals-dlq with EVENT_RECORD_CONFLICT, with no overwrite or second PR.

Consumer settings: batch size 1, zero batching delay, maximum concurrency 3, and 10 retries with exponential delay from 15 seconds capped at 300 seconds. Exhausted retries go to tv-github-signals-dlq. Invalid messages and terminal conflicts are explicitly quarantined there; failed quarantine writes are retried. These failures stay in Cloudflare and GitHub rather than generating unrelated channel messages. Inspect the DLQ and logs when troubleshooting; it has no automatic consumer. Both queues currently retain messages for 24 hours, so a DLQ is not a permanent audit archive. Reprocess only the original normalized event after resolving its failure, retaining its event ID and timestamp. Delayed signals remain subject to the AI's freshness checks.

Deployment metadata and consumer settings are archived in bridge/deployment.json. Existing GITHUB_TOKEN and WEBHOOK_SECRET are inherited by name, never read or replaced. Existing compatibility settings are retained; logs and traces are enabled with query-string redaction. No scheduled handler or daily-research change is introduced.

A crashed verifier claim or ambiguous Slack delivery still requires explicit recovery; automatic lease takeover is deliberately absent to avoid concurrent duplicate posts. This system does not provide a transactional exactly-once guarantee across GitHub, the hosted agent and Slack.

## Hosted verification

Existing automation: Automation_c05c20dbe4a881919c6ecc3e8e6bd58d.
Renamed GitHub Trigger Test -> AI Entry Verification Agent, preserving its repository/event subscription. Only pull_request opened and v2 signal PRs are processed. Code PRs and synchronize events are ignored.

The self-contained installed instructions are archived in automation/entry-verifier.txt.
The verifier independently resolves contracts and requests IBKR daily/5-minute OHLCV and current quotes, then available Massive/TradingView fallbacks. It checks the existing V5.5 Swing Retest rules: real swing-level retest before breakout, actual PDH/PDL, EMA50/100/200 direction, contemporaneous executable entry, known running intraday extreme stop, previously confirmed forward swing TP1, risk/reward, market and relevant sector. No fixed minimum RR or invented targets are added.

APPROVE is a research judgment, WAIT means incomplete/unconfirmed evidence, and REJECT means invalid evidence/setup. Tests always produce WAIT — SIMULATION_ONLY. Delayed/stale/unknown critical data, closed regular sessions, missing intraday coverage or unresolved instrument/session mapping cannot produce live approval. Freshness is checked again before sending: signal <=600s, real-time executable quote <=60s, expected completed 5-minute bar <=10min during an open session, plus latest completed daily session. Record exact data cutoffs and provenance, not just retrieval time. Missing levels are N/A.

These are hosted agent instructions, not a deterministic market-analysis engine in the Worker. Provider access and the hosted agent's tool availability must be verified in actual runs. Never claim live trade approval readiness from a simulated holiday test.

## Slack delivery

Each eligible real signal creates one concise parent: linked ticker/name, direction, APPROVE/WAIT/REJECT, verified RR (or N/A), and a one-sentence entry/wait/reject reason. Direction is explicitly colored and labeled: 🟩 📈 LONG｜做多, 🟥 📉 SHORT｜做空. The decision is on a separate line: 🟢 APPROVE, 🟡 WAIT, 🔴 REJECT. A SHORT may be approved; direction color never substitutes for the decision label. Bold ticker/labels and separate RR/reason lines keep the parent readable. The complete rationale, price levels, counterevidence, market/sector context and data freshness go in a reply under that exact parent, with thread_ts from its acknowledged message and reply_broadcast=false. Detailed replies are not also posted as new channel messages. Technical identifiers and transport logs stay in the GitHub audit.

Persist exact parent/detail texts before delivery and save their separate timestamps and acknowledgement states. A partial delivery must never resend a confirmed parent; explicit recovery checks the thread and completes only a missing reply. New parents are found by their exact linked PR URL; legacy messages may also be found by canonical event ID. Simulated/connectivity tests are recorded silently by default with delivery status SUPPRESSED_SIMULATION; Slack delivery requires an explicit request for that test or bounded test window. Tests remain WAIT and can never be live APPROVE. All three decisions remain enabled for real signals.

## Tests and recovery

Run `node tests/bridge.test.mjs` with a current Node runtime. Tests use an isolated mocked queue and GitHub API and do not contact GitHub or broker services. Coverage includes credentials, byte limit, invalid fields, timezone/ticker normalization, deterministic IDs, price conflicts, concurrent duplicates, failed PR creation/recovery, uncertain replies, simulation and credential exclusion, acceptance before GitHub work, failed enqueue, automatic consumer retries and conflict quarantine.

Integration evidence belongs in evidence/. The successful full integration test was a user-triggered TradingView simulated alert (PR #4), verified through the deployed Worker, GitHub audit files and actual Slack delivery. A separate GitHub-injected equity test (PR #3) exercised independent market analysis. A temporary preview-only scheduled diagnostic did not invoke its handler; it was removed without deployment. No cron schedule was created.

To recover an interrupted verifier: inspect the exact source PR/claim/decision/delivery and Slack by exact PR URL (or event ID for legacy messages), including the parent and replies, establish that no execution is still active, reconcile any actual Slack acknowledgement, then explicitly resume the same claimed event using its stored decision. Never clear claims or blindly resend. Never reclassify a test as live.

On 2026-11-27, TradingView reported timeouts although JPM/BBY/NFLX PRs were created. The old synchronous JPM request took 5,444 ms, exceeding TradingView's documented three-second limit. Worker 2.1.0 fixes this using durable asynchronous delivery. A simulated SHORT event was submitted twice to the production receiver under a three-second client timeout: HTTP 202 in 0.283534 s and 0.326655 s, with exactly one TEST_TRIGGER PR #24. The AI completed this test as WAIT / SIMULATION_ONLY and wrote SUPPRESSED_SIMULATION with zero Slack send attempts. All 22 isolated regression checks passed. See evidence/queue-timeout-fix.json for final verification status.
