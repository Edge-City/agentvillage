"""A collector a test starts ends with that test (conftest's `senders_end_with_their_test`).

A collector's flusher keeps offering a refused batch to its address. The test's ingest closes with the test, and the
system may give its port to the next test's server, which would then receive the batch.
"""

from __future__ import annotations

import sys

import pytest

_BEFORE: list = []


def test_a_refused_batch_leaves_its_flusher_running(av, plugin, monkeypatch):
    with av.StubIngest(statuses=[503] * 50) as ingest:
        monkeypatch.setenv("AV_EVENTS_TOKEN", "test-token")
        monkeypatch.setenv("AV_EVENTS_URL", ingest.url)
        collector = sys.modules[f"{plugin.__name__}._collector"].Collector()
        collector.emit("session.started", {"n": 0}, session_id="sess-senders-end")
        collector.buffer.rotate_if_due(force=True)
        thread = collector._thread
        assert thread.is_alive() and len(collector.buffer.ready_files()) == 1
    _BEFORE.append((collector, thread))


def test_that_flusher_ended_with_its_test_and_its_batch_was_never_taken():
    if not _BEFORE:
        pytest.skip("reads what the test above left")
    collector, thread = _BEFORE.pop()
    assert not thread.is_alive()
    assert len(collector.buffer.ready_files()) == 1
