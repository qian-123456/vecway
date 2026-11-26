---
name: vecway-design-intent-audit
description: Use for periodic or pre-release Vecway design-intent audits to surface user overrides, doc drift and regressions before updating active rules.
---

# Scope

Start read-only. Read [DESIGN_INTENT.md](../../../docs/DESIGN_INTENT.md), the documentation map in [AGENTS.md](../../../AGENTS.md), and only the active contracts touched by the selected release or change set. Treat archived audits, plans and old decisions as historical evidence, not active rules.

# Collect evidence

1. Bound the time range and revision (e.g. last audited SHA to HEAD). Inspect Git summaries and targeted diffs for touched decision IDs, reinstated shells or controls, and new implicit actions. Do not treat a commit, test, or existing implementation as user approval.
2. Use only the relevant local session/instance when authorized. Prefer narrow operation/session filters and metadata over raw logs. If a possible override requires reading a conversation, inspect only the relevant user turn and nearby context. Distinguish explicit user choices from AI proposals, tool results and summaries; note unavailable evidence as unknown. Do not upload logs or copy private content/paths into the report or docs.
3. Compare evidence separately against current intent, active docs, and implementation. Classify each finding as confirmed override candidate, superseded wording, active-doc contradiction, observed code regression, or unresolved. Do not infer runtime behavior from code alone; list live checks still needed, following the native acceptance skill where applicable.

# Review, then update

Return a short checklist for user confirmation before editing: decision ID or candidate, change in behavior, affected location, evidence pointer, and proposed keep/replace action. Flag disagreements and unknowns without treating them as policy. If nothing changed, state the range checked and what was not observed.

After confirmation, replace superseded intent in place with the same ID and latest basis. Add only newly confirmed decisions; keep open questions in the non-binding section. Align related active contracts, use archives for historical records, and run the targeted docs guard. Report regression fixes separately from doc edits; do not silently modify product behavior during an audit.
