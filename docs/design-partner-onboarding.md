# Design-partner onboarding checklist

| #   | Step                                                                                     | Owner            | Done when                   |
| --- | ---------------------------------------------------------------------------------------- | ---------------- | --------------------------- |
| 1   | Sign up, create the organization, start the 14-day trial                                 | Partner          | Org visible in console      |
| 2   | Invite admins; assign org_admin / security_admin / governance_admin                      | Partner          | Roles listed in Members     |
| 3   | Add provider key(s) in deployment secrets; activate models                               | NEXORA + Partner | `GET /v1/models` lists them |
| 4   | Run the 5-minute quickstart (`docs/quickstart.md`)                                       | Partner          | A BLOCK row in Requests     |
| 5   | Review default policies; add org-specific rules and sensitive-value fingerprints         | Partner          | Policy version > 1          |
| 6   | Set budgets and quotas                                                                   | Partner          | Budget shown in Cost        |
| 7   | Register MCP servers; discover, approve and grant tools                                  | Partner          | Tool grant listed           |
| 8   | Route one production workload through `/v1`                                              | Partner          | Traffic for 7 days          |
| 9   | Label decisions weekly (false positive / confirmed incident); decide on learning consent | Partner          | Labels present              |
| 10  | Export evidence and run `scripts/compliance_report.py`                                   | Partner          | Report with intact chain    |
| 11  | 30-day review: blocks, false positives, observed tool risk, baseline anomalies           | Both             | Written feedback            |

Data handling: NEXORA never stores raw secrets; prompts are stored only as governed records under your retention. See `/privacy`.
