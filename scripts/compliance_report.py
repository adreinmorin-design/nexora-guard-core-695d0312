#!/usr/bin/env python3
"""Map NEXORA governance exports to SOC 2, ISO/IEC 42001 and EU AI Act controls.

Roadmap P1 item 8. Offline auditor tool: reads the NDJSON files that GET /api/export
(or the console export) produces and writes a control-mapped evidence report as
Markdown and JSON. It never contacts NEXORA and never prints prompts, outputs or
exported row content: only counts, ranges, ids of chain breaks and control status.

    python3 scripts/compliance_report.py \\
        --requests requests.ndjson --governance governance.ndjson --audit audit.ndjson \\
        --out-md report.md --out-json report.json

A control is "evidenced" when the export contains the records it relies on, otherwise
"no evidence in this export". This is evidence support for an assessment, not a
certification or a legal opinion; an assessor decides whether a control is met.
Standard library only (Python 3.9+).
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from pathlib import Path
from typing import Any, Callable, Iterable

Rows = list[dict[str, Any]]

DISCLAIMER = (
    "Evidence support only. This report shows which records in the export relate to each "
    "control; it does not certify compliance. An assessor decides whether a control is met."
)


def read_ndjson(path: str | None) -> Rows:
    if not path:
        return []
    rows: Rows = []
    with open(path, encoding="utf-8") as handle:
        for number, line in enumerate(handle, 1):
            line = line.strip()
            if not line:
                continue
            try:
                row = json.loads(line)
            except json.JSONDecodeError as error:
                raise SystemExit(f"{path}:{number}: not NDJSON ({error.msg})") from None
            if not isinstance(row, dict):
                raise SystemExit(f"{path}:{number}: expected a JSON object per line")
            rows.append(row)
    return rows


def chain_check(governance: Rows) -> dict[str, Any]:
    """Consecutive positions must link: previous_event_hash == the prior event's hash.

    A date-range export starts mid-chain, so only links between exported neighbours
    are checked; a gap in chain_position is reported as a gap, not a break.
    """
    by_org: dict[str, Rows] = {}
    for row in governance:
        by_org.setdefault(str(row.get("org_id")), []).append(row)
    breaks: list[dict[str, Any]] = []
    gaps = 0
    checked = 0
    for org, rows in by_org.items():
        rows.sort(key=lambda r: int(r.get("chain_position") or 0))
        for prev, cur in zip(rows, rows[1:]):
            if int(cur.get("chain_position") or 0) != int(prev.get("chain_position") or 0) + 1:
                gaps += 1
                continue
            checked += 1
            if cur.get("previous_event_hash") != prev.get("event_hash"):
                breaks.append(
                    {"org_id": org, "chain_position": cur.get("chain_position"),
                     "event_id": cur.get("event_id")}
                )
    return {
        "events": len(governance),
        "organizations": len(by_org),
        "links_checked": checked,
        "position_gaps": gaps,
        "breaks": breaks,
        "intact": not breaks,
    }


def summarize(requests: Rows, governance: Rows, audit: Rows) -> dict[str, Any]:
    decisions = Counter(str(r.get("decision")) for r in requests)
    blocked = [r for r in requests if r.get("decision") == "BLOCK"]
    blocked_no_provider = [
        r for r in blocked
        if not r.get("provider_response_id") and not (r.get("input_tokens") or 0)
        and not float(r.get("cost_usd") or 0)
    ]
    actions = Counter(str(a.get("action")) for a in audit)
    gov_decisions = Counter(str(g.get("decision")) for g in governance)
    timestamps = sorted(
        str(t) for t in (
            [r.get("created_at") for r in requests]
            + [g.get("event_timestamp") for g in governance]
            + [a.get("created_at") for a in audit]
        ) if t
    )
    orgs = {str(r.get("org_id")) for r in requests + governance + audit if r.get("org_id")}
    return {
        "organizations": sorted(orgs),
        "range": {"first": timestamps[0] if timestamps else None,
                  "last": timestamps[-1] if timestamps else None},
        "requests": {
            "total": len(requests),
            "by_decision": dict(sorted(decisions.items())),
            "policy_versioned": sum(1 for r in requests if r.get("policy_version") is not None),
            "agent_requests": sum(1 for r in requests if r.get("actor_type") == "agent"),
            "blocked": len(blocked),
            "blocked_without_provider_call": len(blocked_no_provider),
            "redacted": sum(1 for r in requests if r.get("redacted")),
        },
        "governance": {
            "by_decision": dict(sorted(gov_decisions.items())),
            "enforcement_points": dict(sorted(Counter(
                str(g.get("enforcement_point")) for g in governance).items())),
            "chain": chain_check(governance),
        },
        "audit": {"by_action": dict(sorted(actions.items()))},
    }


def _count(summary: dict[str, Any], *actions: str) -> int:
    by_action = summary["audit"]["by_action"]
    return sum(n for a, n in by_action.items() if a in actions or any(
        a.startswith(p[:-1]) for p in actions if p.endswith("*")))


# Each control: (framework, id, title, evidence description, evidence count function).
Control = tuple[str, str, str, str, Callable[[dict[str, Any]], int]]
CONTROLS: list[Control] = [
    ("SOC 2", "CC6.1", "Logical access security",
     "Agent requests admitted with a hashed, scoped credential; denied requests recorded",
     lambda s: s["requests"]["agent_requests"]),
    ("SOC 2", "CC6.2", "Access provisioning with authorization",
     "Agent connections approved by a signed-in user (agent.connection_approved), tool grants",
     lambda s: _count(s, "agent.connection_approved", "mcp.grant")),
    ("SOC 2", "CC6.3", "Access modification and removal",
     "Agent disconnections and credential rotation, tool status changes",
     lambda s: _count(s, "agent.disconnected", "agent.credential_rotated", "mcp.tool-status")),
    ("SOC 2", "CC7.2", "Monitoring for anomalies and security events",
     "Governed decisions on every request (BLOCK, REDACT, REQUIRE_APPROVAL recorded)",
     lambda s: s["requests"]["total"]),
    ("SOC 2", "CC7.3", "Evaluation of security events",
     "Blocked requests that never reached a provider (0 tokens, $0, no provider response)",
     lambda s: s["requests"]["blocked_without_provider_call"]),
    ("SOC 2", "CC8.1", "Change management",
     "Decisions carry the policy version in force; tool and server registrations audited",
     lambda s: s["requests"]["policy_versioned"]
     + _count(s, "control.register-mcp", "mcp.discovered", "mcp.tool-status")),
    ("ISO/IEC 42001", "A.6.2.6", "AI system operation and monitoring",
     "Per-request governance decisions and enforcement points",
     lambda s: s["governance"]["chain"]["events"]),
    ("ISO/IEC 42001", "A.6.2.8", "AI system recording of event logs",
     "Hash-chained governance events with intact links",
     lambda s: s["governance"]["chain"]["events"] if s["governance"]["chain"]["intact"] else 0),
    ("EU AI Act", "Art. 12", "Record-keeping",
     "Automatically recorded, hash-chained governance events over the system's use",
     lambda s: s["governance"]["chain"]["events"] if s["governance"]["chain"]["intact"] else 0),
    ("EU AI Act", "Art. 14", "Human oversight",
     "Decisions held for human approval, decision labels and approvals",
     lambda s: s["requests"]["by_decision"].get("REQUIRE_APPROVAL", 0)
     + s["governance"]["by_decision"].get("REQUIRE_APPROVAL", 0)
     + _count(s, "decision.labeled", "approval.*")),
    ("EU AI Act", "Art. 15", "Accuracy, robustness and cybersecurity",
     "Restricted data and injection attempts blocked before the provider",
     lambda s: s["requests"]["blocked_without_provider_call"]),
    ("EU AI Act", "Art. 26(6)", "Deployers keep automatically generated logs",
     "Logs present for the exported range (retention of at least six months is the "
     "deployer's obligation; check the range covers it)",
     lambda s: s["governance"]["chain"]["events"] + s["requests"]["total"]),
]


def build(requests: Rows, governance: Rows, audit: Rows) -> dict[str, Any]:
    summary = summarize(requests, governance, audit)
    controls = []
    for framework, cid, title, evidence, count in CONTROLS:
        n = count(summary)
        controls.append({
            "framework": framework, "control": cid, "title": title,
            "evidence": evidence, "records": n,
            "status": "evidenced" if n > 0 else "no evidence in this export",
        })
    return {"disclaimer": DISCLAIMER, "summary": summary, "controls": controls}


def to_markdown(report: dict[str, Any]) -> str:
    s = report["summary"]
    chain = s["governance"]["chain"]
    lines = [
        "# NEXORA governance evidence: control mapping", "",
        f"_{report['disclaimer']}_", "",
        f"- Organizations: {len(s['organizations'])}",
        f"- Range: {s['range']['first'] or '—'} to {s['range']['last'] or '—'}",
        f"- Requests: {s['requests']['total']} ({', '.join(f'{k} {v}' for k, v in s['requests']['by_decision'].items()) or 'none'})",
        f"- Blocked before any provider call: {s['requests']['blocked_without_provider_call']} of {s['requests']['blocked']}",
        f"- Governance events: {chain['events']}; links checked {chain['links_checked']}, "
        f"gaps {chain['position_gaps']}, breaks {len(chain['breaks'])} "
        f"({'intact' if chain['intact'] else 'BROKEN'})",
        "", "| Framework | Control | Title | Evidence | Records | Status |",
        "| --- | --- | --- | --- | ---: | --- |",
    ]
    for c in report["controls"]:
        lines.append(f"| {c['framework']} | {c['control']} | {c['title']} | {c['evidence']} "
                     f"| {c['records']} | {c['status']} |")
    if chain["breaks"]:
        lines += ["", "## Chain breaks", ""]
        lines += [f"- org {b['org_id']}, position {b['chain_position']}, event {b['event_id']}"
                  for b in chain["breaks"]]
    return "\n".join(lines) + "\n"


def main(argv: Iterable[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--requests", help="requests NDJSON export")
    parser.add_argument("--governance", help="governance NDJSON export")
    parser.add_argument("--audit", help="audit NDJSON export")
    parser.add_argument("--out-md", default="compliance-report.md")
    parser.add_argument("--out-json", default="compliance-report.json")
    args = parser.parse_args(list(argv) if argv is not None else None)
    if not (args.requests or args.governance or args.audit):
        parser.error("give at least one of --requests, --governance, --audit")
    report = build(read_ndjson(args.requests), read_ndjson(args.governance),
                   read_ndjson(args.audit))
    Path(args.out_json).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    Path(args.out_md).write_text(to_markdown(report), encoding="utf-8")
    chain = report["summary"]["governance"]["chain"]
    print(f"Wrote {args.out_md} and {args.out_json}; chain "
          f"{'intact' if chain['intact'] else 'BROKEN'}.")
    # A broken chain is a finding the caller must see, so the exit code says so.
    return 0 if chain["intact"] else 3


if __name__ == "__main__":
    sys.exit(main())
