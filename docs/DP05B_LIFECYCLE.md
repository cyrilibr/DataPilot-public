# DP-05B.5-C | Isolated lifecycle and recovery

**Synthetic only. Live ingress stays closed.** This supersedes the B switch and restart procedure. Follow the [isolation and preflight](DP05B_CANDIDATE.md) and the [execution policy](DP05B_EXECUTION.md). The owner reported successful Windows Docker runs at the B baseline, including 489 passed, two deselected, both operational scenarios and a 281.44 MiB candidate sample. Those results predate this change. [V1 keeps live activation disabled](RELEASE_RECORD_V1.md#known-limitations).

## Trust and routing

A Windows Python owner process holds the only control streams. It uses the local Docker CLI to create stopped containers, checks project, service, generation and container identity and starts each attached without a TTY. It receives no application password or MAC. No new host listener, container Docker socket, browser control path, runtime switch, public route or dependency. Treat Docker access as privileged. Trust the operator, frozen checkout and images, guest kernel, private network membership, endpoint ownership, HAProxy, issuer and worker. Shared HMAC excludes outsiders. A compromised worker holds the same key and can forge records or ignore local checks.

HAProxy only selects the worker for exact turn POST and OPTIONS. It starts fully down, probes a private path on the Unix socket every 250 ms, requires two healthy samples and marks down on one failure with active worker sessions shut down. The frontend cannot route to the private check. The independent proxy check covers worker stalls even if Windows cannot send a stop command. A transient proxy-only failure can recover while the same healthy generation remains authorized. Price in probe delay and scheduling. HTTP framing and interrupted transports can yield proxy errors or EOF. The separate analytics process still owns all six GETs and the closed handler, including body and origin error precedence. Maintenance leaves DB, analytics and router running. Only final disposal takes them down.

## State and evidence

| State | Required evidence or next action |
|---|---|
| closed | Fresh project and generation. No grant to route. Verify six GETs, disabled preflight and closed POST. |
| starting | Commit-bound receipt, second inventory and HBA verification. Issuer listener acknowledged. Worker server started, real SCRAM probes and initial acceptance observed. |
| ready | Same inventory through a second accepted challenge. Only the first renewal delay is shortened to two seconds in this fixture. Normal renewal remains 240 seconds. Check socket ownership, TCP denial and closed routing again. |
| enabling | Explicit synthetic command allows the worker check to succeed. Require real routed OPTIONS, rejection, conflict and successful synthetic POST plus GET probes. |
| open | Both supervisors' peer streams must remain live. Sample container CPU, memory and PIDs. No background service after the scenario. |
| requested | From any nonterminal state. Stop grants, close admission, drain and stop both peers. Verify every process and independently contain the role. |
| confirmed | Both drain replies, normal container exits, successful independent login containment and session check, closed route and six GETs. Only this state can authorize the explicitly selected second generation. |
| failed | Process termination, containment and closed routing verified, with missing or failed drain, interrupted startup or abnormal exit. No re-arm. |
| unknown | Invalid transition or unverifiable process, containment or routing. Keep fenced. Preserve evidence and escalate to the owner. |

Progress follows the table in order until shutdown. Any failure signals fencing, including invalid or missing acknowledgements, unexpected generation or sequence, stale issuer, lost renewal and clock exceptions. Invalid transitions latch unknown and still attempt containment. A new supervisor starts closed. Never reuse a retained project for a new run.

The attached protocol allows one outstanding challenge per peer. The host checks a monotonically increasing sequence, generation, role, nonce shape, acceptance count and inventory. The guest checks the exact echoed challenge. POST pins admission eligibility before any asynchronous host exchange. A request that arrives during renewal pause can still be validated, with no authority to use a replacement lease. For successful POSTs, another host exchange precedes the final synchronized check of the pinned lease and turn deadline. This authorizes ASGI response start. Network delivery remains a separate event. Missing supervision cannot be revived after the local window expires. The issuer readiness acknowledgement means the authenticated socket is listening. Only worker acceptance proves the full exchange succeeded. Initial approval uses the trusted disposable bootstrap's verified inventory. This is insufficient to approve a live inventory.

## Bounds and containment

- Each host loop waits 120 ms between replies. Reject a gap of two seconds, time reversal, clock disagreement of 100 ms or more or issuer silence of 1.5 seconds at worker observation. The Linux supervisor checks a three-second boot-clock window inside lease validation and arms a process alarm. Closing either control stream fails closed. Thread and signal scheduling are assumed. A frozen kernel cannot execute a deadline.
- The worker wraps the entire ASGI call including sends in a 23-second cooperative timeout. Existing 20-second turn, five-second execution, two-second connect and one-second cancel budgets remain. Uvicorn has one-second keepalive and two-second graceful shutdown. Admission closes permanently. Intentional shutdown must make the first readiness-gate closure to qualify for confirmation. A prior closure after the final status sample still fails shutdown. The worker allows six seconds for executor drain and renewal join within eight seconds including server join. Confirm both permits, renewal quiescence, no transport connections or server tasks and a stopped server thread. Unresolved cleanup retains quarantine. A ten-second process alarm covers stuck cooperative shutdown.
- The host waits up to eleven seconds total for attached monitors, then checks each container. A two-second Docker stop grace is followed by fresh state inspection even on command failure. Require matching identity, no running, paused, dead or restarting state and PID zero. Created-but-never-started can establish absence only. CLI calls have independent timeouts, including five seconds for each process inspection or stop, 30 seconds for ordinary Compose calls and 55 for provisioning. These limits do not bound an unresponsive OS or prove remote completion.
- The named bootstrap remains inspectable after exit. A flushed generation receipt precedes possible commit. A second owner connection verifies inventory, expiration and principal before approval. A lost commit reply or interrupted bootstrap can leave a login. After requesting stops, an independent admin-only recovery process on .7 removes approval, verifies cluster, database and exact role identity, serializes with provisioning, clears LOGIN and password, commits, terminates matching sessions and checks the result. A further owner connection rejects remaining restricted, worker, issuer, bootstrap or local client sessions. A missing receipt permits only a serialized absence check. No identity guess or broad termination. Coordinate privileged changes exclusively.
- Fixed lifecycle events report generation, state, acceptance counts, route checks, drains, cancellations, pending cleanup, quarantine, process outcomes and session verification. `pending_observed` counts historical cancellation and cleanup waits. A positive `unresolved` means quiescence could not be established. Confirmed shutdown requires successful drain, zero unresolved operations and zero quarantines. Renewal and service failures persist through drain. Logging failure fences the generation and blocks confirmation while process and database containment still run. No private payloads, bindings, raw exceptions, credentials or control frames in lifecycle logs. Attached peers disable Docker log retention. Container stats are point samples. Keep all operational evidence separate from business data and frozen forecast metrics.

## Host continuity is an activation blocker

Windows checks elapsed time against UTC and [awake time](https://learn.microsoft.com/en-us/windows/win32/api/realtimeapiset/nf-realtimeapiset-queryunbiasedinterrupttime), outside the Docker guest. A restored peer with an older sequence cannot resume against an advancing host. This detects some discontinuities. It cannot prove the absence of a short suspend, a snapshot within the current exchange, replay of buffered control or data, or restoration of all participants. The final host exchange precedes synchronized ASGI response-start authorization. Send completion and client receipt occur separately. A response authorized before a fault may already be buffered.

The synthetic client, router and transport buffers all reside in the guest. The Windows process is outside that domain but does not own those network connections. There is **no authoritative external wire fence** here. No host port is published. Before activation require an independently controlled default-deny path outside the restoration domain with exclusive ownership of all ingress and existing client connections, guaranteed revocation before resumed forwarding, connection invalidation and deliberate fresh authorization. Verify sleep, short and long freezes and rollback on a dedicated disposable host. Neither simulation, Linux boot ID, BOOTTIME, heartbeats nor password expiry closes this gap.

## Owner verification after independent review

Use a fresh non-elevated Windows PowerShell at the reviewed backend root. Complete the [B preflight](DP05B_CANDIDATE.md#preflight), including route and image checks. Require the existing local Python 3.12 environment. No downloads, builds, live requests or simultaneous projects. Run sequentially, stopping at any unexpected result.

```powershell
git rev-parse --show-toplevel HEAD
git status --short
.\.venv\dp05b1\local\Scripts\python.exe -I -B -V
powershell.exe -NoProfile -File .\infra\test-copilot.ps1
if ($LASTEXITCODE) { throw 'Regression failed' }
foreach ($scenario in 'recover','issuer','supervisor','orphan','proxy') {
    powershell.exe -NoProfile -File .\infra\test-candidate.ps1 -Scenario $scenario
    if ($LASTEXITCODE) { throw "Stop after $scenario" }
}
```

- `recover` explicitly requests two complete cycles in one project. Require distinct generations, two accepted leases each, repeated closed/open/fenced checks, two confirmed shutdowns and preserved GETs. Offline setup replaces restricted password and MAC, changes protected generation markers and removes old Unix socket entries after verified stops. Fresh processes bind new sockets. Admin and analytics credentials remain with their original services. Require the prior containment receipt, NOLOGIN, null verifier, no sessions, identical cluster, OIDs, IPs and inventory in the regrant transaction. No schema or grant changes on recovery. A partial rotation blocks recovery. The default `none` scenario exercises a single cycle.
- `issuer` kills the isolated issuer. `supervisor` cuts both actual attach clients without a stop frame. Both wait for worker admission of a partial POST first. Require interrupted upload, GET availability, independent peer exits before fallback stop, closed routing and **failed** shutdown with confirmed containment. These are control-loss injections, not physical resume tests.
- `orphan` exits the bootstrap immediately after commit with code 74 before approval. No worker starts. Require independent containment, closed checks and **failed** shutdown. Each successful scenario must verify project cleanup. Failure of an expected fault assertion still fails the script.
- `proxy` waits for admission of a partial POST, verifies HAProxy reported the worker up with no close record for the probe port, and pauses that exact worker container. Require a down health transition and a single HAProxy close record for that port on `worker/turns` with termination state beginning in `D` (server marked down). The upload must see EOF or reset within eight seconds. New POST and preflight requests must be denied and all six analytics GETs must succeed. Verify while the same worker PID is still paused, before requesting any service stop. The synthetic close record contains only the client source port, selected backend and server, and termination state. These observations bracket the fault and attribute stream termination to HAProxy. They do not measure the exact instant of suspension. The scenario fences before unpausing for containment and requires **failed** shutdown and verified project cleanup.

### Interrupted run

On host supervisor failure PowerShell attempts a separate containment run if it can identify the worker. If both owners disappear there is no guarantee of immediate password revocation. Keep the candidate isolated. Verify the printed project, current generation, cluster, local context, image IDs, stopped or surviving bootstrap, service labels, network and volume ownership against the original evidence. Never substitute Olist. From the same reviewed root in a fresh shell, supply the recorded values in `$project`, `$generation` and `$cluster` only after that verification.

```powershell
$env:COMPOSE_DISABLE_ENV_FILE = '1'
$env:DP05_WHEEL = (Resolve-Path .venv/dp05b1/sqlglot-28.10.1-py3-none-any.whl).Path.Replace('\','/')
$env:DP05_CLUSTER = $cluster
$env:DP05_GENERATION = $generation
.\.venv\dp05b1\local\Scripts\python.exe -I -B infra/candidate_supervisor.py $project contain
if ($LASTEXITCODE) { throw 'Owner intervention required. Preserve evidence.' }
```

Containment alone cannot recover lost drain evidence. Expect failed shutdown with independently confirmed stops, sessions clear, disabled login and fenced routing. Unknown identity or state requires DB-owner investigation. Never restart in place. Only after independent verification and operator approval dispose of this unique synthetic project using `docker compose -p $project -f infra/compose.candidate.yaml --profile isolated down --volumes --remove-orphans --timeout 5`.

The C checkpoint supplies source and portable evidence only. Require actual Linux checks above before D. D must still measure sustained renewal, timing, load, memory, cancellation and GET regression under representative synthetic data. Live activation requires the external fence, independent review and all separate activation gates.
