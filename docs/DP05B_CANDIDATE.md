# DP-05B.5-B | Decision and isolated candidate

Decision recorded before implementation, against c6b4c6f. This milestone covered synthetic testing. [V1 keeps live activation disabled](RELEASE_RECORD_V1.md#known-limitations).

## Decision

Keep the existing API behind a small HAProxy HTTP router. Run the existing deterministic endpoint alone in a second Uvicorn process. Only the router can reach its private Unix HTTP socket. Keep the existing authenticated lease socket separate. Give the worker a single reserved database address and no TCP listener. Use a disposable PostgreSQL cluster on a dedicated internal network. Publish no ports. Exercise the router from a private test client. Route only the exact turn POST and OPTIONS during explicit synthetic testing. Keep both fenced by default and preserve analytical GET traffic across disablement.

- Sharing FastAPI state would give a worker access to the analytics password and PG environment. Two public ports would bypass one entry policy and change the browser contract.
- An application-level proxy would need new body, disconnect, header duplication and timeout handling. Choose a version-pinned local HAProxy image for routing instead. It adds a trusted HTTP parser. Test framing and error precedence at this boundary. Do not normalize bad credentials or inject trusted headers.
- Use one trusted offline secret initializer, a one-shot bootstrap and a separate standing issuer. Deliver different Linux volumes to each identity. Only the initializer and bootstrap need to handle both database secrets for provisioning. Keep the worker password out of the issuer. Never move a privileged container onto the approved worker IP.
- Create a fresh NOLOGIN role, validate its inventory, set a **time-limited** SCRAM login and record the exact identity before committing one transaction. Refuse existing roles. Require a second confirmed connection before authorizing issuance. Prove real restricted access on the worker during lease exchange. Preserve a private receipt for independent containment even if commit acknowledgement is lost. No permanent credential promotion in this checkpoint.

Trust Linux identities, host and Docker administrators, database owner, pinned code, router and worker. Shared HMAC cannot defend against a compromised worker. The private network assumes trusted membership and address ownership. Guest clocks and password expiry cannot establish safety across Windows suspend or VM restoration. Put the authoritative external fence and lifecycle supervisor in DP-05B.5-C. Keep the candidate private and disposable.

## Operator procedure | Synthetic only

The normal Compose file, API entry point, frozen contract and evaluator are unchanged. Never combine this Compose file with any other project. Do not mount real data or supply real passwords. The candidate uses disposable Linux volumes, generated credentials, a tmpfs database and a synthetic fixture artifact from the existing test helper. The artifact and zero-volume Gold spine share the synthetic-lab-1 version and dates. No publisher, ingestion or inference command runs.

### Preflight

Use a fresh non-elevated Windows PowerShell process at the reviewed backend root. Check the commit, read both scripts and Compose files, and verify local Linux Docker context and available capacity before either run. Reserve 172.30.251.0/28 for the legacy suite and 172.30.252.0/28 through 172.30.254.0/28 for the candidate (one /28 in each /24). Check Docker and Windows routes, including VPNs. Stop on overlap, unrelated mounts, non-private networks, insufficient idle capacity or image uncertainty.

```powershell
git rev-parse --show-toplevel HEAD
git status --short
docker context show
docker info --format '{{.OSType}} {{.MemTotal}} {{.NCPU}}'
Get-CimInstance Win32_OperatingSystem | Select-Object FreePhysicalMemory
Get-NetRoute -AddressFamily IPv4 | Select-Object DestinationPrefix
docker network inspect (docker network ls -q) --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}} {{end}}'
docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}'
docker image inspect --format '{{.Id}}' datapilot-warehouse:checks haproxy:3.2.6-alpine postgres:16-alpine@sha256:1a66d744c1b459e13b05a8fca341da84cb63383e99ce262210efee5a319d4551
Get-FileHash .venv/dp05b1/sqlglot-28.10.1-py3-none-any.whl
```

Require trusted local image IDs, checks dependencies from the repository Dockerfile, SQLGlot hash from the scripts, ≥4 GiB free host RAM and a Docker VM with ≥4 GiB and two CPUs plus adequate free headroom. The checks and HAProxy tags are mutable. Record approved IDs privately and prevent retagging. Python source and the wheel are read-only bind mounts. Freeze them for the run. No automatic download, build, port binding or privilege elevation. The offline initializer alone runs as container root for ownership setup outside the database image. Missing images or permissions block testing.

Run each in **its own process**, checking exit status before continuing.

```powershell
powershell.exe -NoProfile -File .\infra\test-copilot.ps1
if ($LASTEXITCODE) { throw 'Regression failed' }
powershell.exe -NoProfile -File .\infra\test-candidate.ps1
if ($LASTEXITCODE) { throw 'Candidate failed or unresolved' }
```

The [legacy suite](DP05B_EXECUTION.md) still uses a synthetic multi-secret checks container for SQL regressions. Only the new candidate exercises the separated bootstrap. The old description of an operator logging in with the worker password is superseded. The new `provision` requires the trusted cluster and a precommit receipt callback. The disposable regression callback uses memory and tests receipt failure rollback. Only the candidate persists recovery state.

### Identity and boundary checks

| Candidate process | Linux UID and primary GID | Credentials and authority |
|---|---:|---|
| analytics | 65534 | Analytics secret only. Sets its own PG location and API password. Read-only synthetic Lab directory. |
| worker | 21002 | Restricted secret and MAC, supplemental 21003 for HTTP socket ownership. No operator source mounts or analytics login. |
| issuer | 21001 | Trusted postgres secret and MAC, supplemental 21002 for lease socket ownership. Only private PostgreSQL socket and read-only receipt access in addition to control. |
| bootstrap / independent recovery | 21004 | One-shot admin plus restricted secret for verifier creation / separate admin-only volume for recovery. Supplemental 21001 for receipt group. |
| router | 21003 | No DB credentials. Reads the worker socket. DP-05B.5-C removes the admin socket and switch. |
| test client | 21005 | Entry network only. No private mounts. |

- Setup refuses nonempty or missing mounts. Keep generated secret volumes local and short lived. Directories 0500 and files 0400 belong to the exact recipient. Runtime checks require matching UID/GID, exact filenames, regular single-link files and distinct random values. Start through a cleared environment with fixed PATH, Python settings and no PG overrides. The database wrapper exports its own disposable initialization material inside its container. Never inspect process environments. Admins can read volumes and memory.
- Only PostgreSQL .2, worker .3, issuer .4, analytics .5, bootstrap .6 and recovery .7 belong on the private 172.30.252 network. Only worker .3 is permitted SCRAM for datapilot_copilot. The five role-specific HBA rules precede the disposable defaults. The router and analytics share a separate reports network. Only the test client reaches the entry listener. No host ports. Default caps are 256 MiB, 0.5 CPU and 64 PIDs per service, setup 512 MiB, PostgreSQL 768 MiB, one CPU and 128 PIDs. Validate these trial caps before any larger exercise.
- Require /control 21001:21002 0750 and lease 0660 with existing mutual peer checks, challenge and MAC. Require /turns 21002:21003 0750 and http 0660. HTTP relies on private mount membership and filesystem permissions. No TCP worker listener. The runner tests direct TCP refusal both from the entry client and the issuer network. No Docker socket or data directory in issuer or worker.
- The B checkpoint used an offline switch. **The [C lifecycle procedure](DP05B_LIFECYCLE.md) supersedes B startup, shutdown, recovery and switch commands.** Run it after the preflight above. Never restart a retained generation or stop the router as a Copilot maintenance step.

## Checkpoint evidence

Local Windows Python 3.12.13 with repository dependencies and SQLGlot 28.10.1. The 30 candidate tests cover configuration, ASGI behavior and simulated identity, provisioning and containment failures. The broader portable run passed 286 including these, with 21 deselected. Full pytest collection required Linux fcntl. Four cleanup tests also failed in a preliminary subset because Windows lacks clock_gettime_ns. No clock fallback was added. Docker CLI was unavailable and the Linux engine pipe denied access. No container, HAProxy, SCRAM, HBA, real file ownership, SQL transaction, cancellation or resource result is inferred from portable tests. Require both scripts above and independent review. **Olist rehearsal and activation remain NO-GO.**
