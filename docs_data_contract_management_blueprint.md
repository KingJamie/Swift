# Databricks Data Contract Management — Solution Blueprint

## 1) Databricks App (UI/UX) specification

### Personas and roles
- **Requester (DevOps/Data Engineer)**: Initiates draft from ADO-linked flow, edits draft, submits for approval.
- **Contract Steward**: Validates completeness and enforceability, can request changes.
- **Approver (Domain Owner / Data Product Owner group)**: Approves/rejects contract versions.
- **Platform Admin**: Manages role mappings, policies, LLM settings, stamp jobs.
- **Operations / Onboarding User**: Uses group onboarding dashboard for continuity and incidents.
- Role binding is **Entra group-first**, individual overrides only as exception.

### App pages
1. **Dashboard (role-based)**
   - Tiles: My pending drafts, pending approvals, active contracts, open incidents, SLA breaches.
   - Filters by domain, data product, owner group, status.
2. **Contract Library**
   - Search facets: `domain`, `data_product`, `owner_group_id`, `contracted_object_fqn`, `status`, `requester`, `work_item_id`.
   - Result row: contract ID, name, current version, status, owner group, last updated.
3. **Create Draft (ADO-driven and manual)**
   - Pre-populated from ADO payload.
   - AI suggestion panel (clearly marked *AI-suggested* fields).
4. **Contract Editor**
   - Sections: metadata, contracted objects, schema expectations, DQ rules, freshness/SLA, responsibilities, incident routing.
   - JSON/YAML spec preview + validation status.
5. **Approval Workbench**
   - Side-by-side: previous active version vs proposed version diff.
   - Approve, reject (mandatory reason), send-back.
6. **Publishing & Stamp Status**
   - Stamp job details for Unity Catalog tags/properties/comments.
   - Retry with idempotency key.
7. **Incidents & SLA Monitor**
   - Live queue by severity, owner group, aging, escalation level.
8. **Group Onboarding View**
   - “Contracts owned by my group”, pending approvals, unresolved incidents, contact roster.
9. **Admin & Governance**
   - Role-to-group map, LLM model/prompt registry, policy flags, secret references, audit explorer.

### Core workflows and validations
- **Draft creation**
  - Requires `work_item_id`, `work_item_url`, requester identity.
  - If started from ADO toggle, draft auto-created and link back posted.
- **Edit/submit**
  - Required fields: name, purpose, owner group, at least one contracted object, lifecycle targets, min one enforceable rule.
  - Validate object exists in UC (table/view minimum).
  - Validate owner group exists in Entra.
- **Approval**
  - Cannot approve if contract spec invalid or missing mandatory routing/SLA.
  - All AI-prefilled fields must be explicitly accepted or edited by human.
- **Activation**
  - Status progression enforced: `DRAFT_PENDING_REQUESTER -> PENDING_APPROVAL -> APPROVED -> ACTIVE` (or `REJECTED`; later `DEPRECATED`).
- **Deprecation**
  - Requires replacement contract/version or retirement reason.

## 2) Backend/API design (Databricks SQL + endpoints)

### API style
- Databricks App backend service calling Databricks SQL Warehouse / Lakehouse tables.
- REST JSON endpoints with `Idempotency-Key` header for mutating calls.
- Standard error envelope:
  - `error_code`, `message`, `details`, `trace_id`, `retryable`.

### Key endpoints
- `POST /api/drafts`
  - Input: `work_item_id`, `work_item_url`, optional `ado_payload`, optional `pr_diff_ref`, `dbt_manifest_ref`.
  - Behavior: create or return existing open draft by idempotency + work item.
- `POST /api/drafts/{draft_id}/prefill`
  - Invokes LLM suggestion pipeline.
  - Stores each suggestion with `is_ai_suggested=true`, model+prompt references.
- `PATCH /api/drafts/{draft_id}`
  - Partial updates with optimistic concurrency (`row_version`).
- `POST /api/drafts/{draft_id}/submit`
  - Validates and creates candidate contract version; sets status `PENDING_APPROVAL`.
- `POST /api/contracts/{contract_id}/versions/{version_id}/approve`
  - Creates approval record, sets `APPROVED`, optionally auto-activate.
- `POST /api/contracts/{contract_id}/versions/{version_id}/activate`
  - Runs UC stamping job idempotently, then sets `ACTIVE`.
- `POST /api/contracts/{contract_id}/versions/{version_id}/reject`
  - Mandatory reason; status `REJECTED`.
- `GET /api/contracts` (search/browse)
- `GET /api/contracts/{contract_id}`
- `GET /api/incidents`
- `POST /api/webhooks/ado/change-approval`
  - Triggered from ADO state transition.
- `POST /api/webhooks/dq-run`
  - Receives DQ job results and maps to incidents.

### Idempotency and retries
- `idempotency_keys` table keyed by `(endpoint, key_hash, requester_id)`.
- For approval/activation/stamping use deterministic operation key: `contract_id:version_id:operation`.
- Safe retries return prior success payload.

## 3) Lakehouse data model (Unity Catalog)

Namespace example: `governance.contracts`.

### Core entities
1. `contracts`
- **PK**: `contract_id` (UUID)
- Fields: `contract_name`, `domain`, `data_product`, `owner_group_id`, `requester_user_id`, `current_status`, `current_version_id`, `created_at`, `updated_at`.

2. `contract_versions`
- **PK**: `version_id` (UUID)
- **FK**: `contract_id -> contracts.contract_id`
- Fields: `version_number`, `status` (required lifecycle enum), `contract_spec_json`, `contract_spec_yaml`, `change_summary`, `submitted_by`, `approved_by`, `approved_at`, `activated_at`, `is_current`.

3. `contracted_objects`
- **PK**: `contracted_object_id`
- **FK**: `version_id`
- Fields: `object_type` (UC_TABLE/UC_VIEW/FILE/API), `asset_fqn`, `uc_catalog`, `uc_schema`, `uc_object_name`, `classification`, `criticality`.

4. `contract_schema_expectations`
- **PK**: `schema_expectation_id`
- **FK**: `contracted_object_id`
- Fields: `column_name`, `expected_type`, `nullable`, `constraints_json`, `is_ai_suggested`, `confirmed_by_user`.

5. `contract_quality_rules`
- **PK**: `dq_rule_id`
- **FK**: `version_id`, optional `contracted_object_id`
- Fields: `rule_type` (completeness/uniqueness/range/custom_sql), `rule_expression`, `threshold`, `severity`, `quarantine_policy`, `enabled`.

6. `contract_slas`
- **PK**: `sla_id`
- **FK**: `version_id`
- Fields: `freshness_minutes`, `availability_target_pct`, `latency_ms_target`, `breach_grace_minutes`, `escalation_policy_id`.

7. `contract_responsibilities`
- **PK**: `responsibility_id`
- **FK**: `version_id`
- Fields: `role_type` (OWNER/STEWARD/APPROVER/ONCALL), `entra_group_id`, `backup_group_id`, `contact_channel`.

8. `work_item_links`
- **PK**: `work_item_link_id`
- **FK**: `contract_id`, optional `draft_id`
- Fields: `work_item_id`, `work_item_url`, `ado_project`, `ado_area_path`, `ado_tags`, `ado_state`, `last_sync_at`.

9. `draft_sessions`
- **PK**: `draft_id`
- Fields: `status`, `source` (ADO/MANUAL), `requester_user_id`, `owner_group_id_suggested`, `prefill_payload_json`, `expires_at`, `submitted_version_id`.

10. `approvals`
- **PK**: `approval_id`
- **FK**: `version_id`
- Fields: `approver_group_id`, `approver_user_id`, `decision` (APPROVE/REJECT/REQUEST_CHANGES), `comment`, `decided_at`.

11. `uc_stamp_runs`
- **PK**: `stamp_run_id`
- **FK**: `version_id`
- Fields: `operation_key`, `target_asset_fqn`, `tag_values_json`, `status`, `attempt`, `error_message`, `started_at`, `ended_at`.

12. `audit_events`
- **PK**: `audit_event_id`
- Fields: `event_type`, `entity_type`, `entity_id`, `actor_user_id`, `actor_group_id`, `source_system`, `trace_id`, `event_ts`, `before_json`, `after_json`.

### Enforcement/operations entities
13. `dq_rule_runs`
- **PK**: `dq_run_id`
- **FK**: `version_id`
- Fields: `run_ts`, `job_id`, `pipeline_id`, `environment`, `status`.

14. `dq_results_by_contract`
- **PK**: `dq_result_id`
- **FK**: `dq_run_id`, `dq_rule_id`, `contract_id`
- Fields: `asset_fqn`, `passed`, `observed_value`, `threshold`, `severity`, `sample_ref`.

15. `dq_incidents`
- **PK**: `incident_id`
- **FK**: `contract_id`, `version_id`, `dq_run_id`
- Fields: `asset_fqn`, `owner_group_id`, `severity`, `status` (OPEN/ACK/CLOSED), `opened_at`, `ack_at`, `closed_at`, `teams_thread_id`, `escalation_level`.

16. `dq_sla_breaches`
- **PK**: `breach_id`
- **FK**: `incident_id`, `sla_id`
- Fields: `breach_type`, `breach_value`, `target_value`, `detected_at`, `escalated_at`, `resolved_at`.

17. `idempotency_keys`
- **PK**: `idempotency_id`
- Fields: `endpoint`, `key_hash`, `requester_user_id`, `request_hash`, `response_json`, `created_at`, `expires_at`.

## 4) Automation flows

### Flow 1: ADO → Draft → Submit/Approve → ADO update
1. ADO work item enters **Change Approval** and `Data Contract Required=true`.
2. ADO service hook calls `/api/webhooks/ado/change-approval` with work item payload.
3. System creates `draft_sessions` + `work_item_links` (idempotent by work item + state revision).
4. Prefill service composes context (work item text/tags/area path + optional PR diff/dbt manifest + Entra org hints) and stores AI suggestions.
5. App notification/invitation sent to requester + suggested owner group.
6. Requester edits/accepts suggestions and submits draft.
7. Approval workbench routes to approver group; decision logged in `approvals`.
8. On approval, version status updates and activation pipeline runs UC stamping.
9. Back-write to ADO work item fields/comment: Contract Link, Contract ID, Status, Version.
10. Release gate checks contract status (`ACTIVE` required for progression, policy-driven exceptions possible).

### Flow 2: Post-approval stamping to Unity Catalog
1. Activation job fetches contracted UC objects from approved version.
2. For each object, apply tags/properties/comments:
   - `data_contract_id`
   - `owner_group_id`
   - optional `contract_version`
3. Record each attempt in `uc_stamp_runs` with operation key.
4. If repeated call with same key, return prior success (idempotent).

## 5) Enforceability design

### Contract spec storage and execution
- `contract_spec_json` (canonical machine-readable), optional YAML mirror for human readability.
- Enforceability dimensions:
  - **Schema** (columns/types/nullability/constraints)
  - **DQ rules** (SQL assertions, thresholds, severity)
  - **Freshness/SLA**
- Execution options on Databricks:
  - Delta Live Tables expectations or SQL jobs for rules.
  - dbt tests mapped to `contract_quality_rules` where available.
- Results pipeline writes:
  - `dq_rule_runs`
  - `dq_results_by_contract`
  - `dq_incidents`
  - `dq_sla_breaches`

### Optional quarantine
- Per-rule `quarantine_policy`: `NONE`, `ROW_QUARANTINE`, `DATASET_HOLD`.
- For row quarantine, failed rows written to designated quarantine Delta table with `dq_run_id`, `rule_id`, and lineage metadata.

## 6) Incident routing design

### Mapping and routing logic
1. DQ failure event includes `asset_fqn`, `dq_rule_id`, `dq_run_id`.
2. Resolve active contract/version by `asset_fqn -> contracted_objects -> contract_versions(is_current=true, status=ACTIVE)`.
3. Resolve owner via `contracts.owner_group_id` or role override from `contract_responsibilities`.
4. Create/update incident in `dq_incidents` (dedupe by open incident key: `contract_id+asset_fqn+rule_id+window`).
5. Send Teams notification to mapped channel/group with deep links.
6. SLA timer checks breach thresholds; escalate to backup/on-call group and then governance ops.

### Role onboarding continuity
- Onboarding view keyed to Entra group shows all owned contracts + open incidents + pending approvals.
- When membership changes, continuity is preserved because primary ownership is group-based, not person-bound.

## 7) Security, governance, and LLM controls

### Identity and RBAC
- Entra SSO for all app users.
- Group-based roles mapped in `role_assignments` config (admin-managed).
- Least privilege:
  - UI users: scoped read/write through API only.
  - Service principals: separate for ADO webhook, UC stamping, DQ ingestion.

### Secrets and credentials
- Use Databricks secret scopes backed by Azure Key Vault.
- No secrets in code or contract specs.
- Managed identities/service principals for ADO and Teams integrations.

### LLM governance
- LLM used only for suggestion/prefill (never auto-activate).
- Data minimization/redaction pipeline before prompts (mask PII/secrets/tokens).
- Persist `llm_interactions` metadata: `model_name`, `model_version`, `prompt_template_id`, `prompt_hash`, `input_redaction_level`, `response_ref`.
- Prompt registry with approved templates and change control.
- UI labels AI fields explicitly until human confirms.

### End-to-end audit traceability
- Every mutation writes `audit_events` with `trace_id`.
- Maintain chain:
  - `work_item_id -> draft_id -> contract_id/version_id -> dq_run_id -> incident_id`.
- Retention and immutable append logs for audit/compliance.

## 8) Phased implementation plan (thin slices)

### Phase 0 — Foundations (2–3 sprints)
- Create UC schema/tables, status enums, and audit framework.
- Build contract library read-only UI.
- Implement Entra SSO + baseline RBAC.

### Phase 1 — ADO-triggered draft MVP
- Webhook ingestion from ADO change approval.
- Draft/session/work-item linkage.
- Manual editor + validation + submit/approve flow.
- ADO back-update with contract link/status.

### Phase 2 — AI prefill and versioning hardening
- LLM suggestion service with redaction and prompt registry.
- AI labeling/confirmation UX.
- Contract diff view and robust version approvals.

### Phase 3 — UC stamping and release gating
- Activation pipeline with idempotent stamp runs.
- ADO release gate policy checks (`ACTIVE` required).

### Phase 4 — DQ enforcement + incidents
- Rule execution integration (DLT/SQL/dbt tests).
- Incident routing to Teams and SLA escalations.
- Onboarding continuity dashboard.

### Phase 5 — Production hardening
- SLOs/monitoring, retry/backoff, DR strategy, runbooks.
- Security reviews and model governance audit.

## Testing strategy

### Unit tests
- Validation engine (required fields, status transitions, schema checks).
- Idempotency service logic.
- Incident mapping/escalation rules.

### Integration tests
- ADO webhook -> draft creation -> ADO back-write.
- Approval -> UC stamping idempotency.
- DQ result ingestion -> incident creation/escalation.

### End-to-end tests
- Journey A: work item toggle to ACTIVE contract.
- Journey B: failing rule to Teams escalation and SLA breach.
- RBAC scenarios by Entra group role.

### Non-functional tests
- Load test contract search and incident dashboards.
- Chaos/retry tests for webhook replay and stamping failures.
- Security tests: token misuse, privilege escalation, prompt-injection resilience.

## Representative contract_spec (JSON)

```json
{
  "contract_id": "dc_3f6c...",
  "version": 4,
  "metadata": {
    "name": "Customer Orders Gold Contract",
    "domain": "Sales",
    "data_product": "Orders360",
    "owner_group_id": "entra-group-sales-data-owners"
  },
  "contracted_objects": [
    {"type": "UC_TABLE", "asset_fqn": "main.gold.customer_orders"}
  ],
  "schema_expectations": [
    {"column": "order_id", "type": "STRING", "nullable": false}
  ],
  "quality_rules": [
    {
      "rule_id": "dq_unique_order_id",
      "type": "uniqueness",
      "expression": "count(*) = count(distinct order_id)",
      "threshold": 1.0,
      "severity": "HIGH",
      "quarantine_policy": "ROW_QUARANTINE"
    }
  ],
  "sla": {"freshness_minutes": 60, "availability_target_pct": 99.5},
  "responsibilities": {
    "owner_group_id": "entra-group-sales-data-owners",
    "steward_group_id": "entra-group-sales-data-stewards",
    "oncall_group_id": "entra-group-sales-oncall"
  },
  "ai_suggestions_present": true
}
```

## Sequence flow A — ADO-triggered draft to approval
1. ADO flag set at Change Approval.
2. Webhook creates/updates draft session.
3. Prefill suggests contract metadata/rules.
4. Requester confirms AI suggestions, edits details.
5. Submit sets `PENDING_APPROVAL`.
6. Approver group decides (approve/reject).
7. If approved, activate and stamp UC.
8. Update ADO with contract status + link.

## Sequence flow B — DQ failure to Teams escalation
1. Scheduled/streaming DQ run executes rules.
2. Failure written to `dq_results_by_contract`.
3. Router maps `asset_fqn` to active contract.
4. Incident created and Teams alert posted.
5. SLA timer monitors acknowledgment/resolution.
6. If breach: escalate to backup/on-call/governance.
7. Closure updates incident + audit trail.

## Assumptions
- Databricks Apps is available for internal UI hosting.
- Approved LLM endpoint exists and is reachable from Databricks runtime.
- ADO supports service hooks and work item custom fields/comments for status back-write.
