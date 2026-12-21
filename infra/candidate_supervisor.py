"""Windows owner process for ONE disposable project. No network listener, secrets or Docker mount."""
import ctypes
import json
import os
import re
import subprocess
import sys
import time
from threading import Event, Thread
from uuid import uuid4


def require(condition):
    if not condition:
        raise RuntimeError("unverified lifecycle")


EDGES = {
    "closed": {"starting", "requested"},
    "starting": {"ready", "requested"},
    "ready": {"enabling", "requested"},
    "enabling": {"open", "requested"},
    "open": {"requested"},
    "requested": {"confirmed", "failed", "unknown"},
}


def continuous(previous, now):
    # No clock proves physical continuity. A regression, long pause or disagreement is terminal.
    elapsed = [a - b for a, b in zip(now, previous, strict=True)]
    return min(elapsed) >= 0 and max(elapsed) < 2 and max(elapsed) - min(elapsed) < 0.1


def clocks():
    awake = ctypes.c_ulonglong()
    require(ctypes.windll.kernel32.QueryUnbiasedInterruptTime(ctypes.byref(awake)))
    return time.monotonic(), time.time(), awake.value / 10_000_000


def docker(*args, timeout=20):
    return subprocess.run(["docker", *args], stdin=subprocess.DEVNULL, capture_output=True,
                          timeout=timeout, check=True).stdout.decode("ascii").strip()


def stopped(state):
    return (state["Status"] in ("created", "exited") and state["Pid"] == 0
            and not any(state[k] for k in ("Running", "Restarting", "Paused", "Dead")))


class Supervisor:
    def __init__(self, project, generation):
        require(re.fullmatch("dp05b5-synthetic-[0-9a-f]{32}", project))
        require(re.fullmatch("[0-9a-f]{32}", generation))
        self.project, self.generation = project, generation
        self.stop, self.lost = Event(), Event()
        self.state = "closed"
        self.ready = {name: Event() for name in ("worker", "issuer")}
        self.threads, self.drained, self.ids = {}, set(), {}
        self.active = Event()
        self.links = {}
        self.last_issuer = None
        self.inventory = None
        self.log("startup=closed")

    def log(self, event):
        try:
            print(f"generation={self.generation} state={self.state} {event}", flush=True)
        except Exception:
            self.fence()

    def fence(self):
        self.stop.set()
        self.lost.set()

    def move(self, state):
        advancing = state in ("starting", "ready", "enabling", "open")
        acknowledged = all(event.is_set() for event in self.ready.values())
        if (state not in EDGES.get(self.state, ()) or (self.stop.is_set() and advancing)
                or (state in ("ready", "enabling", "open") and not acknowledged)):
            self.fence()
            self.state = "unknown"
            raise RuntimeError("transition refused")
        self.state = state
        if state == "requested":
            self.stop.set()
        self.log("transition")
        if state == "confirmed" and self.lost.is_set():
            self.state = "failed"

    def compose(self, *args, timeout=30):
        return docker("compose", "-p", self.project, "-f", "infra/compose.candidate.yaml",
                      "--profile", "isolated", *args, timeout=timeout)

    def identify(self, name):
        cid = self.compose("ps", "-aq", name)
        require(re.fullmatch("[0-9a-f]{64}", cid))
        require(cid == self.ids.get(name, cid))
        labels = json.loads(docker("inspect", "-f", "{{json .Config.Labels}}", cid))
        require(labels["com.docker.compose.project"] == self.project
                and labels["com.docker.compose.service"] == name
                and labels["dp.generation"] == self.generation)
        self.ids[name] = cid
        return cid

    def inspect(self, cid):
        return json.loads(docker("inspect", "-f", "{{json .State}}", cid, timeout=5))

    def observe(self, line, role, seq, previous):
        generation, who, index, nonce, count, inventory, active = line.split()
        require(active in ("0", "1", "2"))
        require((generation, who, index) == (self.generation, role, str(seq))
                and re.fullmatch("[a-f0-9]{32}", nonce) and re.fullmatch("[0-9]{1,6}", count))
        count = int(count)
        require(previous <= count <= previous + 1 and inventory == (self.inventory if count else "-"))
        if role == "issuer":
            require(count <= 1)
            if count:
                self.last_issuer = time.monotonic()
        else:
            require(self.last_issuer is not None and 0 <= time.monotonic() - self.last_issuer < 1.5)
            if active != "0":
                self.active.set()
        if count != previous:
            self.log(f"{role}_accepted={count}")
        if count >= (2 if role == "worker" else 1):
            self.ready[role].set()
        return f"{generation} {who} {index} {nonce}", count

    def monitor(self, role):
        process = None
        try:
            process = subprocess.Popen(["docker", "start", "-ai", self.ids[role]],
                                       stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                       stderr=subprocess.DEVNULL, text=True, encoding="ascii")
            self.links[role] = process
            seq = accepted = 0
            last = None
            while True:
                line = process.stdout.readline(200)
                if line == "readiness_lost\n":
                    self.fence()
                    self.log(role + "=readiness_or_renewal_lost ingress=revoked")
                    return
                now = clocks()
                require(line.endswith("\n") and (last is None or continuous(last, now)))
                require(abs((now[1] - self.origin[1]) - (now[2] - self.origin[2])) < 0.1)
                last = now
                token, accepted = self.observe(line, role, seq, accepted)
                command = "hold"
                if self.stop.wait(0.12):
                    command = "stop"
                elif role == "worker" and self.state in ("enabling", "open"):
                    require(accepted >= 2)
                    command = "open"
                require(continuous(last, clocks()))
                process.stdin.write(f"{token} {command}\n")
                process.stdin.flush()
                if command == "stop":
                    if role == "worker":
                        counts = process.stdout.readline(128).strip()
                        evidence = re.fullmatch(
                            r"drain=([01]) cancellations=(\d+) pending_observed=(\d+) "
                            r"unresolved=([01]) quarantined=(\d+)",
                            counts)
                        require(evidence)
                        self.log(counts)
                        drain, cancellations, observed, unresolved, quarantined = map(int, evidence.groups())
                        require(drain == 1 and not (unresolved or quarantined) and observed <= cancellations)
                    require(process.stdout.readline(160) == token + " drained\n")
                    require(process.wait(timeout=3) == 0)
                    self.drained.add(role)
                    return
                seq += 1
        except Exception:
            self.fence()
            self.log(f"{role}=lost_or_drain_failed ingress=revoked")
        finally:
            if process and process.poll() is None:
                process.kill()  # CLI only. Container death must be verified separately.

    def start(self, role):
        thread = Thread(target=self.monitor, args=(role,), daemon=True)
        self.threads[role] = thread
        thread.start()
        deadline = time.monotonic() + (80 if role == "worker" else 25)
        while not self.ready[role].wait(0.1):
            require(not self.stop.is_set() and time.monotonic() < deadline)

    def probe(self, mode):
        require(self.compose("run", "-T", "--rm", "--no-deps", "probe", mode) ==
                "Candidate check passed " + mode)
        self.log("routing=" + mode)

    def run(self, previous=None, fault="none"):
        self.origin = clocks()
        if previous is None:
            require(not self.compose("ps", "-aq", "worker", "issuer", "bootstrap"))
        else:
            require(previous.state == "confirmed" and previous.project == self.project
                    and previous.generation != self.generation and previous.inventory)
            for role in self.ready:
                require(stopped(previous.inspect(previous.identify(role))))
        try:
            self.move("starting")
            args = []
            if previous:
                self.compose("run", "-T", "--rm", "--no-deps", "setup", previous.generation, self.generation)
                args = ["infra.candidate_operator", "bootstrap", os.environ["DP05_CLUSTER"],
                        self.generation, previous.generation, previous.inventory]
            self.compose("up", "--no-start", "--no-deps", "--force-recreate", "worker", "issuer")
            for role in self.ready:
                require(self.inspect(self.identify(role))["Status"] == "created")
            # Named, retained bootstrap allows interrupted provisioning to be stopped and inspected.
            name = self.project + "-grant-" + self.generation
            if fault == "orphan":
                self.compose("run", "-d", "--name", name, "--no-deps", "bootstrap", "infra.candidate_operator",
                             "bootstrap", os.environ["DP05_CLUSTER"], self.generation, "interrupt")
                require(docker("wait", name, timeout=55) == "74")
                self.log("bootstrap=interrupted")
                return
            self.inventory = self.compose("run", "-T", "--name", name, "--no-deps", "bootstrap", *args,
                                          timeout=55)
            require(re.fullmatch("[a-f0-9]{64}", self.inventory))
            if previous:
                require(self.inventory == previous.inventory)
            self.start("issuer")
            self.start("worker")
            self.move("ready")
            modes = self.compose("exec", "-T", "worker", "stat", "-c", "%F %u:%g %a",
                                 "/control", "/control/lease", "/turns", "/turns/http")
            require(modes.splitlines() == ["directory 21001:21002 750", "socket 21001:21002 660",
                                           "directory 21002:21003 750", "socket 21002:21003 660"])
            self.log("socket_modes=verified")
            self.compose("exec", "-T", "issuer", "python", "-B", "-c",
                         "import socket; s=socket.socket(); s.settimeout(2); assert s.connect_ex(('172.30.252.3',8000)) != 0")
            self.probe("fenced")
            self.move("enabling")
            self.probe("open")
            self.move("open")
            ids = self.compose("ps", "-q").split()
            require(len(ids) == 5)
            self.log(docker("stats", "--no-stream", "--format", "{{.Name}} {{.CPUPerc}} {{.MemUsage}} {{.PIDs}}", *ids))
            if fault in ("issuer", "supervisor", "proxy"):
                self.interrupt(fault)
            else:
                require(not self.lost.is_set())
        except BaseException:
            self.fence()
            self.log("run=interrupted ingress=revoked")
            raise
        finally:
            self.shutdown()
        require(self.state == ("failed" if fault in ("issuer", "supervisor", "proxy") else "confirmed"))

    def interrupt(self, fault):
        self.active.clear()
        name = self.project + "-upload"
        self.compose("run", "-d", "--name", name, "--no-deps", "probe",
                     "proxy-upload" if fault == "proxy" else "upload")
        require(self.active.wait(12) and not self.lost.is_set())
        if fault == "proxy":
            self.proxy_fault(name)
            return
        if fault == "issuer":
            docker("kill", self.ids["issuer"])
        else:
            # Drop both real attach clients without sending a stop frame.
            for link in self.links.values():
                link.kill()
        require(self.lost.wait(5))
        require(docker("wait", name, timeout=15) == "0")
        for cid in self.ids.values():
            docker("wait", cid, timeout=12)
            require(stopped(self.inspect(cid)))
        self.probe("fenced")

    def proxy_fault(self, upload):
        worker = self.identify("worker")
        router = self.compose("ps", "-q", "router")
        require(re.fullmatch("[0-9a-f]{64}", router))
        labels = json.loads(docker("inspect", "-f", "{{json .Config.Labels}}", router))
        require(labels["com.docker.compose.project"] == self.project and
                labels["com.docker.compose.service"] == "router")

        def health(log):
            return re.findall(r"Server worker/turns is (UP|DOWN)\b", log)[-1:]

        ports = re.findall(r"^proxy_upload_port=([1-9][0-9]{0,4})$", docker("logs", upload, timeout=5), re.M)
        require(len(ports) == 1 and int(ports[0]) <= 65535)
        close_record = re.compile(rf"^candidate_proxy_upload {ports[0]} (\S+) (\S{{2}})$", re.M)

        original = self.inspect(worker)
        require(original["Running"] and not original["Paused"] and original["Pid"] > 0)
        before = docker("logs", router, timeout=5)
        require(health(before) == ["UP"] and not close_record.search(before))
        self.log("proxy_health=up")
        try:
            require(not self.stop.is_set())
            docker("pause", worker, timeout=5)

            def paused():
                state = self.inspect(worker)
                require(state["Running"] and state["Paused"] and state["Pid"] == original["Pid"] and
                        state["StartedAt"] == original["StartedAt"])

            paused()
            require(not self.stop.is_set())
            deadline = time.monotonic() + 5
            while health(docker("logs", router, timeout=5)) != ["DOWN"]:
                require(time.monotonic() < deadline)
                time.sleep(0.1)
            self.log("proxy_health=down")
            require(docker("wait", upload, timeout=8) == "0")
            closed = docker("logs", router, timeout=5)
            streams = close_record.findall(closed)
            require(len(streams) == 1 and streams[0][0] == "worker/turns" and streams[0][1].startswith("D"))
            self.probe("fenced")
            paused()
            require(health(docker("logs", router, timeout=5)) == ["DOWN"])
            self.log("proxy_sessions=terminated worker=paused")
        finally:
            self.fence()
            if self.inspect(worker)["Paused"]:
                docker("unpause", worker, timeout=5)

    def terminate(self, cid):
        state = self.inspect(cid)
        if not stopped(state):
            try:
                docker("stop", "-t", "2", cid, timeout=5)
            except Exception:
                pass
            state = self.inspect(cid)
        require(stopped(state))
        return state

    def shutdown(self):
        # A protocol fault cannot bypass the independent shutdown path.
        if self.state != "unknown":
            self.move("requested")
        else:
            self.fence()
        deadline = time.monotonic() + 11
        for thread in self.threads.values():
            thread.join(max(0, deadline - time.monotonic()))
        clean = not self.lost.is_set() and self.drained == set(self.ready)
        verified = self.state != "unknown"
        for role in ("worker", "issuer", "bootstrap"):
            try:
                cid = self.identify(role) if role != "bootstrap" else self.project + "-grant-" + self.generation
                if role == "bootstrap":
                    labels = json.loads(docker("inspect", "-f", "{{json .Config.Labels}}", cid))
                    require(labels["com.docker.compose.project"] == self.project and
                            labels["com.docker.compose.service"] == role and labels["dp.generation"] == self.generation)
                state = self.terminate(cid)
                clean &= state["Status"] == "exited" and state["ExitCode"] == 0 and not state["OOMKilled"]
                self.log(role + "=stopped")
            except Exception:
                verified = False
                self.log(role + "=unknown")
        try:
            require(self.compose("run", "-T", "--rm", "--no-deps", "contain") == "Containment verified")
            self.log("sessions=clear login=disabled")
            self.probe("fenced")
            require(verified)
        except Exception:
            if self.state != "unknown":
                self.move("unknown")
            self.log("recovery=blocked verify_processes_sessions_and_route")
            raise
        self.move("confirmed" if clean and not self.lost.is_set() else "failed")


def main():
    project, mode = sys.argv[1:]
    require(mode in ("none", "recover", "issuer", "orphan", "supervisor", "proxy", "contain"))
    require(re.fullmatch("[1-9][0-9]{0,19}", os.environ["DP05_CLUSTER"]))
    require(not any(os.environ.get(key) for key in ("DOCKER_HOST", "DOCKER_CONTEXT", "COMPOSE_PROFILES")))
    require(docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}") in
            ("npipe:////./pipe/dockerDesktopLinuxEngine", "npipe:////./pipe/docker_engine"))
    supervisor = Supervisor(project, os.environ["DP05_GENERATION"])
    if mode == "contain":
        supervisor.shutdown()
        return
    supervisor.run(fault=mode)
    if mode == "recover":
        os.environ["DP05_GENERATION"] = uuid4().hex
        Supervisor(project, os.environ["DP05_GENERATION"]).run(previous=supervisor)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit("Lifecycle failed. Keep fenced and inspect the disposable project.")
