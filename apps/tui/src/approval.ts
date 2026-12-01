import type { Approval } from "@saddlepoint/protocol";

// Present the action before its rationale; keep unfamiliar tool arguments visible.
export function approvalBody(approval: Approval, workspace?: string): string {
  const detail = approval.detail;
  const input = detail.input && typeof detail.input === "object" && !Array.isArray(detail.input)
    ? detail.input as Record<string, unknown> : {};
  const fields = { ...detail, ...input };
  const sections: string[] = [];
  const show = (label: string, value: unknown) => {
    if (value !== undefined && value !== null && value !== "") sections.push(`${label}: ${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`);
  };
  show("Command", fields.command);
  show("File", fields.path ?? fields.file_path ?? fields.filePath);
  show("File changes", fields.fileChanges);
  if (detail.requestKind === "file" && !fields.path && !fields.file_path && !fields.filePath && !fields.fileChanges) sections.push("File paths and diff were not supplied with this request.");
  show("Write access requested under", fields.grantRoot);
  show("Permissions requested", fields.permissions);
  show("Additional permissions", fields.additionalPermissions);
  show("Network access requested", fields.networkApprovalContext);
  show("Branch", fields.branch);
  show("Merge from", fields.sourceWorkspace);
  show("Merge into", fields.targetWorkspace);
  show("Plan to execute", fields.plan);
  show("Tool", detail.name ?? detail.toolName);
  const remaining = Object.fromEntries(Object.entries(input).filter(([key]) => !["command", "path", "file_path", "filePath", "fileChanges", "grantRoot", "permissions", "additionalPermissions", "networkApprovalContext", "branch", "sourceWorkspace", "targetWorkspace", "plan", "cwd"].includes(key)));
  if (Object.keys(remaining).length) show("Arguments", remaining);
  if (detail.input !== undefined && (typeof detail.input !== "object" || Array.isArray(detail.input))) show("Input", detail.input);
  if (!sections.length) sections.push("No action details were supplied with this request. Press d for the full request or o to inspect the agent.");
  show("Working directory", fields.cwd ?? workspace);
  show("Risk", detail.risk);
  show("Why approval is needed", detail.reason ?? detail.justification);
  if (approval.kind === "plan") sections.push("Approving starts execution of this plan in a new session.");
  return sections.join("\n");
}
