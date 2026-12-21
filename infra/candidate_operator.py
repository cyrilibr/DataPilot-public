"""One-shot bootstrap, independent containment, and pinned issuance for the disposable candidate."""
import json
import os
import re
import secrets
import stat
import sys
import threading
from contextlib import contextmanager
from pathlib import Path

import psycopg

from backend.candidate import check_file, credentials, network
from backend.candidate_watch import Watch, supervise
from backend.copilot_control import OPERATOR, denied
from backend.copilot_readiness import DATABASE, ROLE, Target, digest
from backend.copilot_results import require
from infra.copilot_issuer import serve
from infra.copilot_operator import _owner, attest, check_pin, contain, provision

BOOT = 21004
STATE = Path("/receipt")
PIN = STATE / "identity"
APPROVAL = STATE / "confirmed"


def persist(path, value):
    with path.open("x", encoding="ascii") as output:
        os.chmod(path, 0o440)
        json.dump(value, output)
        output.flush()
        os.fsync(output.fileno())
    directory = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def read(path):
    check_file(path, BOOT, OPERATOR, stat.S_IFREG | 0o440)
    require(path.stat().st_nlink == 1 and path.stat().st_size <= 2048)
    return json.loads(path.read_text("ascii"))


@contextmanager
def owner(net, password):
    with psycopg.connect(host=net.server, hostaddr=net.server, port=5432, dbname=DATABASE,
                         user="postgres", password=password, require_auth="scram-sha-256",
                         autocommit=True, connect_timeout=2, options="-c statement_timeout=15000") as db:
        expected = "172.30.252.7" if sys.argv[1] == "contain" else "172.30.252.6"
        require(db.execute("SELECT host(inet_client_addr())").fetchone() == (expected,))
        yield db


def sessions_clear(db):
    require(db.execute("""
        SELECT NOT EXISTS (
            SELECT FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND
            (usename='datapilot_copilot' OR client_addr IN ('172.30.252.3','172.30.252.4','172.30.252.6')
             OR (backend_type='client backend' AND client_addr IS NULL)))
    """).fetchone() == (True,))


def recover(net, password):
    APPROVAL.unlink(missing_ok=True)
    with owner(net, password) as db:
        database = _owner(db, net.server, net.cluster)
        if PIN.exists():
            pin = read(PIN)
            require(pin["generation"] == sys.argv[3] and pin["database_oid"] == database
                    and (pin["address"], pin["cluster"], pin["client"]) == (net.server, net.cluster, net.client))
            contain(db, pin)
        else:
            # No receipt can only establish absence, never authorize changes to an existing role.
            with db.transaction():
                db.execute("SELECT pg_advisory_xact_lock(505005)")
                require(db.execute("SELECT to_regrole('datapilot_copilot')").fetchone() == (None,))
    with owner(net, password) as db:
        require(_owner(db, net.server, net.cluster) == database)
        sessions_clear(db)
    if PIN.exists() and sys.argv[1] == "contain":
        proof = STATE / ("contained-" + sys.argv[3])
        if not proof.exists():
            persist(proof, digest(pin))
        require(read(proof) == digest(pin))


def bootstrap(net, password, restricted, generation=None, previous=None, *, interrupt=False):
    require(not PIN.exists() and not APPROVAL.exists())
    if previous is None:
        require(not any(STATE.iterdir()))
    else:
        require(previous["generation"] != generation)
        require(read(STATE / ("contained-" + previous["generation"])) == digest(previous))
    target = Target(net.server, restricted)

    def remember(data):
        persist(PIN, dict(data, generation=generation))

    try:
        with owner(net, password) as db:
            if previous is not None:
                sessions_clear(db)
                pin = provision(db, target, net.client, net.cluster, remember, previous=previous)
            else:
                pin = provision(db, target, net.client, net.cluster, remember)
        if interrupt:
            os._exit(74)  # Disposable fault case: committed login, no approval or finally.
        # Never use the restricted password on this address. An explicit HBA refusal is required.
        denied(dict(host=net.server, dbname=DATABASE, user=ROLE, password=secrets.token_hex(32), connect_timeout=2))
        with owner(net, password) as db:
            record, _ = attest(db, net.server, net.client, secrets.token_hex(32), secrets.token_bytes(32))
            check_pin(db, pin, record, net.client)
        persist(APPROVAL, digest(dict(pin, generation=generation)))
        print(pin["inventory"], flush=True)
    except Exception:
        if PIN.exists():
            recover(net, password)
        raise


def run():
    global PIN
    action = sys.argv[1]
    net = network()
    generation = sys.argv[3]
    require(re.fullmatch("[0-9a-f]{32}", generation))
    PIN = STATE / generation
    check_file(STATE, BOOT, OPERATOR, stat.S_IFDIR | 0o2750)
    if action == "issuer":
        material = credentials(OPERATOR, {"admin", "mac", "generation"})
        require(material["generation"] == digest(generation))
        pin = read(PIN)
        require(read(APPROVAL) == digest(pin))
        require(pin["generation"] == sys.argv[3])
        ready, stop = threading.Event(), threading.Event()
        threading.excepthook = lambda _: None

        def listen():
            serve(net, bytes.fromhex(material["mac"]), material["admin"], pin, listening=ready, stop=stop)

        def shutdown(service):
            stop.set()
            service.join(6)
            return not service.is_alive()

        supervise("issuer", Watch(), listen, lambda: (1, pin["inventory"]) if ready.is_set() else (0, "-"),
                  shutdown, stopping=stop.is_set)
    elif action == "bootstrap":
        material = credentials(BOOT, {"admin", "restricted", "generation"})
        require(material["generation"] == digest(generation))
        previous = None
        interrupt = sys.argv[4:] == ["interrupt"]
        if len(sys.argv) > 4 and not interrupt:
            require(re.fullmatch("[0-9a-f]{32}", sys.argv[4]))
            previous = read(STATE / sys.argv[4])
            require(previous["generation"] == sys.argv[4] and previous["inventory"] == sys.argv[5])
        bootstrap(net, material["admin"], material["restricted"], generation, previous, interrupt=interrupt)
    else:
        require(action == "contain")
        material = credentials(BOOT, {"admin", "generation"})
        require(material["generation"] == digest(generation))
        recover(net, material["admin"])
        print("Containment verified")


if __name__ == "__main__":
    try:
        run()
    except Exception:
        sys.exit("Operator blocked. Keep ingress fenced. Containment unresolved until independently verified.")
