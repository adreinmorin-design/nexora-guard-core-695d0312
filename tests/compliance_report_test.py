"""Tests for scripts/compliance_report.py (roadmap P1.8). Standard library only.

Run: python3 -m unittest discover -s tests -p "compliance_report_test.py"
"""

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import compliance_report as cr  # noqa: E402

ORG = "00000000-0000-4000-8000-0000000018a1"


def chain(n, start=1):
    rows, prev = [], None
    for i in range(start, start + n):
        h = f"{i:064x}"
        rows.append({"event_id": f"e{i}", "org_id": ORG, "chain_position": i,
                     "previous_event_hash": prev, "event_hash": h,
                     "event_timestamp": f"2026-12-02T00:00:{i:02d}Z",
                     "enforcement_point": "PRE_EXECUTION", "decision": "ALLOW"})
        prev = h
    return rows


REQUESTS = [
    {"id": "r1", "org_id": ORG, "created_at": "2026-12-02T00:00:01Z", "actor_type": "agent",
     "decision": "LOG", "policy_version": 1, "input_tokens": 60, "cost_usd": 0.000006,
     "provider_response_id": "p1"},
    {"id": "r2", "org_id": ORG, "created_at": "2026-12-02T00:00:02Z", "actor_type": "agent",
     "decision": "BLOCK", "policy_version": 1, "input_tokens": 0, "cost_usd": 0,
     "provider_response_id": None, "reason": "4111 1111 1111 1111"},
    {"id": "r3", "org_id": ORG, "created_at": "2026-12-02T00:00:03Z", "actor_type": "user",
     "decision": "BLOCK", "policy_version": None, "input_tokens": 12, "cost_usd": 0.01,
     "provider_response_id": "p3"},
    # Blocked, no tokens and no provider id, but charged: not a clean pre-provider block.
    {"id": "r4", "org_id": ORG, "created_at": "2026-12-02T00:00:03Z", "actor_type": "agent",
     "decision": "BLOCK", "policy_version": 1, "input_tokens": 0, "cost_usd": 0.02,
     "provider_response_id": None},
]
AUDIT = [
    {"org_id": ORG, "action": "agent.connection_approved", "created_at": "2026-12-02T00:00:04Z"},
    {"org_id": ORG, "action": "agent.disconnected", "created_at": "2026-12-02T00:00:05Z"},
    {"org_id": ORG, "action": "decision.labeled", "created_at": "2026-12-02T00:00:06Z"},
]


def control(report, cid):
    return next(c for c in report["controls"] if c["control"] == cid)


class ComplianceReportTest(unittest.TestCase):
    def test_controls_are_evidenced_from_the_export(self):
        report = cr.build(REQUESTS, chain(5), AUDIT)
        s = report["summary"]
        self.assertEqual(s["requests"]["blocked"], 3)
        # Only the blocked request with no tokens, cost or provider response counts.
        self.assertEqual(s["requests"]["blocked_without_provider_call"], 1)
        self.assertEqual(s["requests"]["policy_versioned"], 3)
        self.assertTrue(s["governance"]["chain"]["intact"])
        self.assertEqual(s["governance"]["chain"]["links_checked"], 4)
        self.assertEqual(control(report, "CC6.2")["records"], 1)
        self.assertEqual(control(report, "CC6.3")["records"], 1)
        self.assertEqual(control(report, "Art. 14")["records"], 1)
        self.assertEqual(control(report, "Art. 12")["status"], "evidenced")
        self.assertIn("does not certify", report["disclaimer"])

    def test_missing_evidence_is_reported_not_assumed(self):
        report = cr.build([], [], [])
        self.assertTrue(all(c["status"] == "no evidence in this export"
                            for c in report["controls"]))

    def test_a_broken_link_is_detected_and_record_keeping_loses_its_evidence(self):
        events = chain(4)
        events[2]["previous_event_hash"] = "f" * 64
        report = cr.build([], events, [])
        c = report["summary"]["governance"]["chain"]
        self.assertFalse(c["intact"])
        self.assertEqual([b["chain_position"] for b in c["breaks"]], [3])
        self.assertEqual(control(report, "Art. 12")["records"], 0)
        self.assertEqual(control(report, "A.6.2.8")["records"], 0)

    def test_a_range_export_starting_mid_chain_or_with_gaps_is_not_a_break(self):
        events = chain(3, start=40) + chain(2, start=90)
        events[3]["previous_event_hash"] = "e" * 64  # first after a gap: not checked
        c = cr.chain_check(events)
        self.assertTrue(c["intact"])
        self.assertEqual(c["position_gaps"], 1)
        self.assertEqual(c["links_checked"], 3)

    def test_cli_writes_reports_without_row_content_and_fails_on_a_broken_chain(self):
        with tempfile.TemporaryDirectory() as d:
            paths = {}
            for name, rows in [("requests", REQUESTS), ("governance", chain(3)), ("audit", AUDIT)]:
                p = Path(d, f"{name}.ndjson")
                p.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
                paths[name] = str(p)
            md, js = str(Path(d, "r.md")), str(Path(d, "r.json"))
            args = ["--requests", paths["requests"], "--governance", paths["governance"],
                    "--audit", paths["audit"], "--out-md", md, "--out-json", js]
            self.assertEqual(cr.main(args), 0)
            text = Path(md).read_text(encoding="utf-8") + Path(js).read_text(encoding="utf-8")
            self.assertIn("| SOC 2 | CC7.3 |", text)
            self.assertNotIn("4111", text)  # exported reasons and content never copied
            broken = chain(3)
            broken[1]["previous_event_hash"] = "a" * 64
            Path(paths["governance"]).write_text(
                "".join(json.dumps(r) + "\n" for r in broken), encoding="utf-8")
            self.assertEqual(cr.main(args), 3)

    def test_malformed_ndjson_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d, "bad.ndjson")
            p.write_text("{not json}\n", encoding="utf-8")
            with self.assertRaises(SystemExit):
                cr.read_ndjson(str(p))


if __name__ == "__main__":
    unittest.main()
