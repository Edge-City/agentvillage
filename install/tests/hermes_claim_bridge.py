"""Hermes's own cron claim functions, for sleep_fire_occurrence.test.ts (only when HERMES_AGENT_REF names a checkout).

argv: <hermes checkout> <op> [<job id>] [true|false]. Writes only under $HERMES_HOME; never runs a job's payload.
"""
import json
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, sys.argv[1])
from cron import jobs  # noqa: E402

op = sys.argv[2]
jid = sys.argv[3] if len(sys.argv) > 3 else None
claim_file = Path(os.environ["HERMES_HOME"]) / "test-claim.json"
if op == "init":
    job = jobs.create_job("synthetic claim only; never executed", "0 20 * * *", name="Edge — evening questions", paused=True)
    jobs.update_job(job["id"], {"next_run_at": (datetime.now(timezone.utc) - timedelta(seconds=10)).isoformat()})
    print(json.dumps(job))
elif op == "resume":
    jobs.resume_job(jid)
elif op == "pause":
    jobs.pause_job(jid)
elif op == "edit":
    jobs.update_job(jid, {"schedule": "0 20 * * *"})
elif op == "tick_claim":
    claim = jobs.claim_job_for_fire(jid, return_job=True)
    assert isinstance(claim, dict), "the ticker could not claim"
    claim_file.write_text(json.dumps(claim))
    print(json.dumps(claim))
elif op == "tick_finish":
    claim = json.loads(claim_file.read_text())
    assert jobs.mark_job_run(jid, sys.argv[4] == "true", expected_fire_owner=claim["fire_claim"]["by"])
elif op == "manual_claim":
    print(json.dumps(jobs.claim_job_for_fire(jid, manual=True, return_job=True)))
else:
    raise SystemExit(f"unknown op {op}")
