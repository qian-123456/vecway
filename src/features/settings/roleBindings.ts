import type { AssignmentRow } from "./agentModelAssignments";
import { splitRoleValue } from "./modelRoles";

export function bindingKey(row: AssignmentRow): string {
	return `${row.kind}:${row.name}`;
}

/** Bind to the winning source, never to a role merely sharing a model selector. */
export function bindingTarget(row: AssignmentRow): string | null {
	const { level, via, model } = row.effective;
	if (row.kind !== "agent" || !model || level === 4) return null;
	if (level === 3) return "role:task";
	return via ? `role:${via.slice(1)}` : `model:${splitRoleValue(model).selector}`;
}
