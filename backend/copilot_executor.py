"""One executor per serving process. No caller-supplied SQL or shared API connection."""

import time
from collections import Counter
from threading import BoundedSemaphore, Event, Lock, Thread

import psycopg
from psycopg.types.numeric import Int8

from backend import copilot_results as results
from backend.copilot_guard import validate
from backend.copilot_planner import Plan
from backend.copilot_readiness import Readiness, Target, Unavailable
from backend.copilot_sql import REGISTRY, compile_plan
from backend.copilot_telemetry import logger, phase


class Busy(Unavailable):
    pass


class Cancelled(Unavailable):
    pass


class _Work:
    def __init__(self, rid):
        self.rid = rid
        self.done = Event()
        self.stop = Event()
        self.lifecycle = Lock()
        self.cancel_pending = False
        self.connection = None
        self.result = None
        self.failure = Unavailable
        self.confirmed = False


def _remaining(deadline, work):
    ms = int((deadline - time.monotonic()) * 1000)
    if ms < 1 or work.stop.is_set():
        raise Cancelled()
    return ms


def _read(cursor, bound):
    # psycopg otherwise infers int2 for N <= 100. All values were checked by guard-1.
    statement = REGISTRY[bound.template]
    results.require(bound.sql is statement.sql)
    params = tuple(Int8(value) if pg == "bigint" else value
                   for value, pg in zip(bound.params, statement.parameters, strict=True))
    cursor.execute(statement.sql, params, prepare=True)
    return results.fetch(cursor, bound.template)


def _transaction(db, plan, reads, gate, lease, deadline, work):
    db.execute("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
    db.execute("SET LOCAL search_path = pg_catalog, pg_temp")
    db.execute("SET LOCAL idle_in_transaction_session_timeout = '3s'")
    available = None
    with psycopg.RawCursor(db) as cursor:
        for bound in reads:
            gate.check(lease)
            ms = _remaining(deadline, work)
            # Executor-owned transaction controls, derived only from clamped integer budgets.
            db.execute(f"SET LOCAL lock_timeout = {min(ms, 250)}")
            db.execute(f"SET LOCAL statement_timeout = {min(_remaining(deadline, work), 2000)}")
            _remaining(deadline, work)
            gate.check(lease)
            with phase("query_fetch", work.rid):
                rows = _read(cursor, bound)
            with phase("result_validation", work.rid):
                if bound.template == "meta":
                    dataset = results.metadata(plan.scope, rows)
                elif bound.template == "days":
                    results.require(rows == [((plan.scope.end - plan.scope.start).days,)])
                elif bound.template == "codes":
                    available = results.check_codes(rows)
                else:
                    return results.evidence(plan, dataset, bound.template, rows, available)
    raise Unavailable()


class Executor:
    def __init__(self, target: Target, gate: Readiness):
        if type(target) is not Target or type(gate) is not Readiness or target.address != gate.address:
            raise Unavailable()
        self._target = target
        self._gate = gate
        self._slots = BoundedSemaphore(2)
        self._lock = Lock()
        self.events = Counter()

    def _record(self, name):
        with self._lock:
            self.events[name] += 1
        logger.info("execution=%s", name)

    def begin_turn(self):
        return self._gate.begin()

    def check_ready(self, lease=None):
        self._gate.check(lease)

    def end_turn(self):
        self._gate.end()

    def handoff(self, lease, deadline, send, event):
        return self._gate.handoff(lease, deadline, send, event)

    def drain(self, timeout=6.0):
        """Close admission before maintenance. False forbids changes until operator recovery."""
        self._gate.close()
        limit = time.monotonic() + timeout
        if not self._gate.drained(limit):
            return False
        acquired = 0
        try:
            for _ in range(2):
                if not self._slots.acquire(timeout=max(0, limit - time.monotonic())):
                    return False
                acquired += 1
            return True
        finally:
            for _ in range(acquired):
                self._slots.release()

    def _worker(self, work, plan, reads, lease, connect_by, deadline):
        db = None
        try:
            self._gate.check(lease)
            _remaining(connect_by, work)
            with phase("connect", work.rid):
                db = psycopg.connect(**self._target.options(), autocommit=True)
            work.connection = db
            _remaining(connect_by, work)
            if (db.info.server_version != lease.server_version or db.info.user != lease.role
                    or db.info.dbname != lease.database or db.info.hostaddr != lease.address):
                self._gate.close()
                raise Unavailable()
            self._gate.check(lease)
            work.result = _transaction(db, plan, reads, self._gate, lease, deadline, work)
        except (results.Changed, results.OutsideCoverage, results.ResultLimit) as failure:
            work.failure = type(failure)
        except Cancelled:
            work.failure = Cancelled
        except psycopg.errors.QueryCanceled:
            self._record("query_canceled")
        except psycopg.errors.LockNotAvailable:
            self._record("lock_timeout")
        except (psycopg.errors.InsufficientPrivilege, psycopg.OperationalError):
            self._gate.close()
        except Exception:
            # Drop the exception (including its context) at the worker boundary.
            pass
        finally:
            self._cleanup(db, work)

    def _cleanup(self, db, work):
        start = time.monotonic_ns()
        try:
            if db is not None and db.info.transaction_status != psycopg.pq.TransactionStatus.IDLE:
                db.execute("ROLLBACK")
                results.require(db.info.transaction_status == psycopg.pq.TransactionStatus.IDLE)
            work.confirmed = True
        except Exception:
            work.result = None
        finally:
            try:
                if db is not None:
                    db.close()
                    results.require(db.closed)
            except Exception:
                work.confirmed = False
            logger.info("request=%s phase=connection_cleanup outcome=%s elapsed_ms=%d", work.rid,
                        "confirmed" if work.confirmed else "quarantined", (time.monotonic_ns() - start) // 1_000_000)
            if work.confirmed:
                if work.stop.is_set():
                    self._record("termination_confirmed")
                    if work.result is not None:
                        self._record("late_completion")
            else:
                self._gate.close()
                self._record("quarantined")
            with work.lifecycle:
                if work.confirmed and not work.cancel_pending:
                    self._slots.release()
                work.done.set()

    def _cancel(self, work):
        until = time.monotonic() + 1
        sender = None
        with work.lifecycle:
            if work.done.is_set():
                return
            work.cancel_pending = True
            work.stop.set()
        self._record("cancel_requested")
        db = work.connection
        if db is not None and not db.closed:
            def cancel():
                try:
                    db.cancel_safe(timeout=0.75)
                except Exception:
                    self._record("cancel_unconfirmed")
            try:
                sender = Thread(target=cancel, daemon=True)
                sender.start()
            except RuntimeError:
                sender = None
                self._record("cancel_unconfirmed")
        # The last of the sender and confirmed cleanup returns the permit.
        with phase("cancel_wait", work.rid):
            if sender is not None:
                sender.join(max(0, until - time.monotonic()))
                if sender.is_alive():
                    self._gate.close()
                    self._record("cancel_pending")
                    return
            with work.lifecycle:
                work.cancel_pending = False
                if work.done.is_set() and work.confirmed:
                    self._slots.release()
            if not work.done.wait(max(0, until - time.monotonic())):
                self._gate.close()
                self._record("cleanup_pending")

    def execute(self, plan: Plan, *, cancel: Event | None = None, deadline: float | None = None,
                lease=None, rid="-"):
        lease = self._gate.begin(lease)
        try:
            with phase("executor", rid):
                return self._execute(plan, cancel, deadline, lease, rid)
        finally:
            self._gate.end()

    def _execute(self, plan, cancel, deadline, lease, rid):
        start = time.monotonic()
        limit = min(start + 5, deadline) if deadline is not None else start + 5
        with phase("guard", rid):
            reads = validate(plan, compile_plan(plan))
        if (cancel and cancel.is_set()) or limit <= time.monotonic():
            raise Cancelled()
        if not self._slots.acquire(blocking=False):
            raise Busy()
        work = _Work(rid)
        connect_by = min(limit, time.monotonic() + 2)
        try:
            Thread(target=self._worker, args=(work, plan, reads, lease, connect_by, limit), daemon=True).start()
        except RuntimeError:
            self._slots.release()
            raise Unavailable() from None
        while not work.done.wait(min(0.01, max(0, limit - time.monotonic()))):
            timeout = connect_by if work.connection is None else limit
            try:
                self._gate.check(lease)
            except Unavailable:
                self._cancel(work)
                raise
            if (cancel and cancel.is_set()) or time.monotonic() >= timeout:
                if time.monotonic() >= timeout:
                    self._record("connect_deadline" if work.connection is None else "database_deadline")
                self._cancel(work)
                raise Cancelled()
        if (cancel and cancel.is_set()) or time.monotonic() >= limit:
            self._record("late_completion")
            raise Cancelled()
        self._gate.check(lease)
        if work.result is None or not work.confirmed:
            raise work.failure()
        return work.result
