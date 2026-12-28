import { afterEach, describe, expect, it } from "vitest";
import {
  decideApproval,
  describeIntegrations,
  executeIntegrationAction,
  getApproval,
  listAudit,
  requestApproval,
} from "../server/workstation/integration-registry";

const originalBase = process.env.RADARMATRIX_API_BASE;
const originalKey = process.env.RADARMATRIX_API_KEY;

afterEach(() => {
  if (originalBase === undefined) delete process.env.RADARMATRIX_API_BASE;
  else process.env.RADARMATRIX_API_BASE = originalBase;
  if (originalKey === undefined) delete process.env.RADARMATRIX_API_KEY;
  else process.env.RADARMATRIX_API_KEY = originalKey;
});

describe("integration registry", () => {
  it("reports RADARMatrix as not connected when unconfigured", async () => {
    delete process.env.RADARMATRIX_API_BASE;
    delete process.env.RADARMATRIX_API_KEY;
    const integrations = await describeIntegrations();
    const matrix = integrations.find((item) => item.id === "radarmatrix");
    expect(matrix).toBeDefined();
    expect(matrix?.connected).toBe(false);
    expect(matrix?.lifecycle).toBe("discovered");
    expect(matrix?.detail).toContain("RADARMATRIX_API_BASE");
  });

  it("rejects unknown integrations and actions", async () => {
    const unknownIntegration = await executeIntegrationAction({
      integrationId: "nope",
      actionId: "x",
      args: {},
      principalId: "test",
      projectId: null,
    });
    expect(unknownIntegration.ok).toBe(false);

    const unknownAction = await executeIntegrationAction({
      integrationId: "radarmatrix",
      actionId: "nope",
      args: {},
      principalId: "test",
      projectId: null,
    });
    expect(unknownAction.ok).toBe(false);
  });

  it("validates required string fields declared in the action schema", async () => {
    const result = await executeIntegrationAction({
      integrationId: "radarmatrix",
      actionId: "matrix.plan",
      args: {},
      principalId: "test",
      projectId: null,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("goal");
  });

  it("gates approval-required actions until approved", () => {
    const approval = requestApproval({ action: "test.write", summary: "Write a file" });
    expect(approval.status).toBe("pending");
    expect(getApproval(approval.id)?.status).toBe("pending");

    const approved = decideApproval(approval.id, "approved");
    expect(approved?.status).toBe("approved");
    expect(getApproval(approval.id)?.status).toBe("approved");
  });

  it("records audit events for executed actions", async () => {
    const before = listAudit(500).length;
    await executeIntegrationAction({
      integrationId: "radarmatrix",
      actionId: "matrix.status",
      args: {},
      principalId: "test",
      projectId: null,
    });
    const after = listAudit(500);
    expect(after.length).toBeGreaterThan(before);
    expect(after[0].action).toBe("radarmatrix.matrix.status");
  });
});
