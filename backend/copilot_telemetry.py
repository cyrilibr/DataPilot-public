"""One local observation per attempted phase, including failures and late work."""

import logging
import time
from contextlib import contextmanager

logger = logging.getLogger("datapilot.copilot")


@contextmanager
def phase(name, request_id):
    start = time.monotonic_ns()
    outcome = "failed"
    try:
        yield
        outcome = "completed"
    finally:
        logger.info("request=%s phase=%s outcome=%s elapsed_ms=%d", request_id, name, outcome,
                    (time.monotonic_ns() - start) // 1_000_000)
