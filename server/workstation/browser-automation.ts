/**
 * radar.browser_automation — end-to-end wiring.
 *
 * RADARMatrix is the authority for tool governance. This module is the
 * execution side of the contract:
 *
 *   1. reCODE asks RADARMatrix to record a `radar.browser_automation` request
 *      (POST /api/tools/request). Matrix validates it against the tool
 *      contract and returns an approval id with status `pending`.
 *   2. A human approves or denies it in RADARMatrix
 *      (POST /api/tools/approvals/:id/approve|deny).
 *   3. Only an `approved` record is executed — through the same browser
 *      adapter the workstation uses (real Chromium host over CDP).
 *   4. The outcome is reported back to RADARMatrix
 *      (POST /api/tools/approvals/:id/complete) so the governance record is
 *      closed, and an audit event is written locally.
 *
 * Nothing here simulates a browser action. If RADARMatrix is not configured
 * the request fails with an explicit error; if the Chromium host is not
 * available the execution fails and that failure is reported to Matrix.
 */
import { matrix, matrixConfigured, type MatrixToolApproval } from "./matrix-client";
import { executeIntegrationAction, recordAudit } from "./integration-registry";

export type BrowserAutomationRequest = {
  action: string;
  tabId?: string;
  url?: string;
  expression?: string;
};

export type BrowserAutomationResult =
  | {
      ok: true;
      approvalId: string;
      status: "pending" | "approved" | "executed";
      executed: boolean;
      data?: unknown;
      detail: string;
    }
  | { ok: false; error: string; code: string };

/** Map a Matrix tool action onto the workstation browser adapter action id. */
function adapterAction(action: string): string | null {
  switch (action) {
    case "browser.tabs.list":
      return "browser.tabs.list";
    case "browser.tab.open":
      return "browser.tab.open";
    case "browser.navigate":
      return "browser.navigate";
    case "browser.screenshot":
      return "browser.screenshot";
    case "browser.evaluate":
      return "browser.evaluate";
    default:
      return null;
  }
}

function adapterArgs(request: BrowserAutomationRequest): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  if (request.tabId !== undefined) args.tabId = request.tabId;
  if (request.url !== undefined) args.url = request.url;
  if (request.expression !== undefined) args.expression = request.expression;
  return args;
}

/**
 * Step 1 — ask RADARMatrix to record the request. Returns the approval id.
 * The action is NOT executed here.
 */
export async function requestBrowserAutomation(input: {
  request: BrowserAutomationRequest;
  principalId: string;
  projectId: string | null;
}): Promise<BrowserAutomationResult> {
  if (!matrixConfigured()) {
    return {
      ok: false,
      code: "NOT_CONFIGURED",
      error: "RADARMatrix is not configured on this server. Set RADARMATRIX_API_BASE and RADARMATRIX_API_KEY.",
    };
  }
  if (!adapterAction(input.request.action)) {
    return { ok: false, code: "INVALID_ACTION", error: `Unknown browser action: ${input.request.action}` };
  }
  try {
    const record = await matrix.requestTool(
      "radar.browser_automation",
      { ...input.request },
      input.projectId,
    );
    recordAudit({
      actor: input.principalId,
      action: "radar.browser_automation.request",
      target: `${record.action}${input.request.url ? ` ${input.request.url}` : ""}`,
      outcome: "ok",
      detail: `approval ${record.approval_id} (${record.status})`,
    });
    return {
      ok: true,
      approvalId: record.approval_id,
      status: record.status === "approved" ? "approved" : "pending",
      executed: false,
      detail: record.approval_required
        ? "RADARMatrix recorded the request; it is pending approval."
        : "RADARMatrix approved the request.",
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "RADARMatrix did not answer.";
    recordAudit({
      actor: input.principalId,
      action: "radar.browser_automation.request",
      target: input.request.action,
      outcome: "error",
      detail: message,
    });
    return { ok: false, code: "MATRIX_ERROR", error: message };
  }
}

/**
 * Step 2 + 3 — decide an approval in RADARMatrix and, when approved, execute
 * the action through the browser adapter and close the governance record.
 */
export async function decideBrowserAutomation(input: {
  approvalId: string;
  decision: "approve" | "deny";
  principalId: string;
  projectId: string | null;
}): Promise<BrowserAutomationResult> {
  if (!matrixConfigured()) {
    return {
      ok: false,
      code: "NOT_CONFIGURED",
      error: "RADARMatrix is not configured on this server. Set RADARMATRIX_API_BASE and RADARMATRIX_API_KEY.",
    };
  }
  let record: MatrixToolApproval;
  try {
    record = await matrix.decideToolApproval(input.approvalId, input.decision);
  } catch (error) {
    const message = error instanceof Error ? error.message : "RADARMatrix did not answer.";
    return { ok: false, code: "MATRIX_ERROR", error: message };
  }

  recordAudit({
    actor: input.principalId,
    action: `radar.browser_automation.${input.decision}`,
    target: record.action,
    outcome: input.decision === "approve" ? "ok" : "denied",
    detail: `approval ${record.id}`,
  });

  if (input.decision === "deny") {
    return {
      ok: true,
      approvalId: record.id,
      status: "pending",
      executed: false,
      detail: "Denied in RADARMatrix; nothing was executed.",
    };
  }

  const actionId = adapterAction(record.action);
  if (!actionId) {
    await reportOutcome(record.id, { ok: false, error: `Unknown browser action: ${record.action}` });
    return { ok: false, code: "INVALID_ACTION", error: `Unknown browser action: ${record.action}` };
  }

  const result = await executeIntegrationAction({
    integrationId: "browser",
    actionId,
    args: adapterArgs(record.params as BrowserAutomationRequest),
    principalId: input.principalId,
    projectId: input.projectId,
    authorityApprovalId: record.id,
  });

  if (!result.ok) {
    await reportOutcome(record.id, { ok: false, error: result.error ?? "Browser action failed." });
    return { ok: false, code: "EXECUTION_FAILED", error: result.error ?? "Browser action failed." };
  }

  await reportOutcome(record.id, {
    ok: true,
    summary: `${record.action} executed through the Chromium host.`,
  });

  return {
    ok: true,
    approvalId: record.id,
    status: "executed",
    executed: true,
    data: result.data,
    detail: `${record.action} executed.`,
  };
}

async function reportOutcome(
  approvalId: string,
  outcome: { ok: boolean; summary?: string; error?: string },
): Promise<void> {
  try {
    await matrix.completeToolApproval(approvalId, outcome);
  } catch {
    // The execution already happened; a failed completion report is surfaced
    // by the audit trail rather than hidden.
    recordAudit({
      actor: "system",
      action: "radar.browser_automation.complete",
      target: approvalId,
      outcome: "error",
      detail: "Could not report the execution outcome back to RADARMatrix.",
    });
  }
}

/** List the governance records RADARMatrix holds for browser automation. */
export async function listBrowserAutomationApprovals(): Promise<
  { ok: true; approvals: MatrixToolApproval[] } | { ok: false; error: string }
> {
  if (!matrixConfigured()) {
    return { ok: false, error: "RADARMatrix is not configured on this server." };
  }
  try {
    const result = await matrix.toolApprovals(100);
    return { ok: true, approvals: result.approvals };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "RADARMatrix did not answer." };
  }
}
