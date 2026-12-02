# Compliance mapping report

`scripts/compliance_report.py` (Python 3.9+, standard library only) turns governance
exports into a control-mapped evidence report for SOC 2, ISO/IEC 42001 and the EU AI Act.
It runs offline on the files `GET /api/export` or the console export produce and never
contacts NEXORA. Reports hold counts, ranges, control status and the ids of any chain
breaks, never prompts, outputs or exported row content.

**Evidence support, not certification.** A control is "evidenced" when the export holds
the records it relies on, otherwise "no evidence in this export". An assessor decides
whether a control is met.

## Run

```bash
for d in requests governance audit; do
  curl -fsS -H "Authorization: Bearer $NEXORA_AGENT_KEY" \
    "https://nexora-guard.adreinmorin.workers.dev/api/export?dataset=$d&from=2026-12-01&to=2026-12-31&format=json" \
    -o "$d.ndjson"
done
python3 scripts/compliance_report.py --requests requests.ndjson \
  --governance governance.ndjson --audit audit.ndjson \
  --out-md report.md --out-json report.json
```

The credential needs `audit:export`. Exit code 3 means the governance hash chain has a
broken link (listed in the report); 0 means every exported link is intact.

## Controls

| Framework     | Control    | Evidence used                                                           |
| ------------- | ---------- | ----------------------------------------------------------------------- |
| SOC 2         | CC6.1      | Agent requests admitted with a hashed, scoped credential                |
| SOC 2         | CC6.2      | `agent.connection_approved`, `mcp.grant`                                |
| SOC 2         | CC6.3      | `agent.disconnected`, `agent.credential_rotated`, `mcp.tool-status`     |
| SOC 2         | CC7.2      | A governed decision on every request                                    |
| SOC 2         | CC7.3      | Blocked requests with 0 tokens, $0 and no provider response             |
| SOC 2         | CC8.1      | Policy version on decisions; tool and server registration events        |
| ISO/IEC 42001 | A.6.2.6    | Governance decisions and enforcement points                             |
| ISO/IEC 42001 | A.6.2.8    | Hash-chained governance events, links intact                            |
| EU AI Act     | Art. 12    | Hash-chained governance events, links intact                            |
| EU AI Act     | Art. 14    | Decisions held for approval, `decision.labeled`, approval events        |
| EU AI Act     | Art. 15    | Restricted data and injection blocked before the provider               |
| EU AI Act     | Art. 26(6) | Logs present for the range (check the range covers at least six months) |

## Chain check

Within each organization, every exported event whose `chain_position` follows the previous
exported event must carry that event's hash in `previous_event_hash`. A date-range export
starts mid-chain, so a position gap is counted as a gap, not a break. Recomputing each
event's own hash needs the canonical encoding in `src/lib/nexora/audit-integrity.ts`; that
offline recomputation is documented in `docs/audit-export.md`.
