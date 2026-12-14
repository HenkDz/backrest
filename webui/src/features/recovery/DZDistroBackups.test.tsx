import { webcrypto } from "node:crypto";
import { TextEncoder } from "node:util";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders as render } from "../../test/render";
import { DZDistroBackups } from "./DZDistroBackups";
import { DZDistroTenantRecovery } from "./DZDistroTenantRecovery";

const fetchBackup = vi.hoisted(() => vi.fn());
vi.mock("../../api/client", () => ({ authenticatedFetch: fetchBackup }));

const snapshotId = "a".repeat(64);
const oldSnapshotId = "b".repeat(64);
const previewId = "c".repeat(32);
const rollbackPreviewId = "0123456789abcdef0123456789abcdef";
const reversePreviewId = "e".repeat(32);
const originalOperationId = "f".repeat(32);
// Known values from DZDistro's v1PlanDigest at 0016e7b.
const selectivePhrase = `APPLY ${previewId} 8885826c5c6b28bbfda7c81c4bf66497d17c5e6cc703c9214ff3197e61c98e92`;
const rollbackPhrase = `APPLY ${rollbackPreviewId} 165ac79bc443e397ef4cafe06204b1c23706db1af35d301180a28efb87eee34c`;
const reversePhrase = `REVERSE ${reversePreviewId} 330b8f9569ea72c7e286239e0444249ec96432eb65bca3dd885d4a902147343c`;
const time = "2026-12-10T03:00:00Z";
const oldTime = "2026-12-09T03:00:00Z";

function body(options?: RequestInit) {
  return options?.method === "POST" ? JSON.parse(String(options.body)) : null;
}

function calls(action: string) {
  return fetchBackup.mock.calls
    .map(([, options]) => body(options))
    .filter((request) => request?.action === action);
}

async function chooseSnapshot(id: string) {
  fireEvent.click(await screen.findByRole("button", { name: "Production" }));
  fireEvent.click(screen.getByRole("button", { name: "Load recent backups" }));
  await screen.findByRole("option", { name: new RegExp(id.slice(0, 12)) });
  fireEvent.change(
    screen.getByRole("combobox", { name: "Recent off-host snapshots" }),
    { target: { value: id } },
  );
}

describe("hosted DZDistro backups", () => {
  beforeEach(() => {
    vi.stubGlobal("crypto", webcrypto);
    vi.stubGlobal("TextEncoder", TextEncoder);
    fetchBackup.mockReset();
    fetchBackup.mockImplementation(async (_url, options?: RequestInit) => {
      const request = body(options);
      const success = (result: object) => ({
        ok: true,
        json: async () => result,
      });
      switch (request?.action) {
        case undefined:
          return success({
            readAt: time,
            environments: {
              staging: { unavailable: true },
              production: {
                latest: { time, snapshot: snapshotId },
                next: { time: "2026-12-11T02:45:00Z", kind: "daily" },
                restore: {
                  state: "verified",
                  time: oldTime,
                  snapshot: oldSnapshotId,
                },
              },
            },
            recoveryConfigured: true,
            tenantConfigured: ["production"],
          });
        case "snapshots":
          return success({
            snapshots: [
              { id: snapshotId, time, tenantEligible: true },
              { id: oldSnapshotId, time: oldTime },
            ],
          });
        case "capabilities":
          return success({
            version: 1,
            previewEnabled: true,
            applyEnabled: true,
            reverseEnabled: true,
            families: ["orders", "customers"],
          });
        case "preview":
        case "preview-reverse": {
          const mode =
            request.action === "preview-reverse" ? "reverse" : request.mode;
          return success({
            version: 1,
            preview: {
              id:
                mode === "rollback"
                  ? rollbackPreviewId
                  : mode === "reverse"
                    ? reversePreviewId
                    : previewId,
              mode,
              snapshotId,
              tenantId: "42",
              expiresAt: "2099-12-10T03:10:00Z",
              ready: true,
              blockers: [],
              changes:
                mode === "rollback"
                  ? [
                      { family: "customers", id: "73", effect: "recover" },
                      { family: "customers", id: "91", effect: "supersede" },
                    ]
                  : [
                      {
                        family: "orders",
                        id: "15",
                        effect: mode === "reverse" ? "compensate" : "recover",
                      },
                      { family: "customers", id: "3", effect: "preserve" },
                    ],
            },
          });
        }
        case "apply":
        case "reverse":
          return success({
            version: 1,
            operation: {
              id: "d".repeat(32),
              previewId: request.previewId,
              mode: request.action === "reverse" ? "reverse" : "rollback",
              tenantId: "42",
              snapshotId,
              state: request.action === "reverse" ? "reversed" : "applied",
            },
          });
        case "rehearse":
          return success({
            rehearsal: {
              snapshotId: oldSnapshotId,
              verifiedAt: time,
              durationMs: 2000,
              rowCounts: { tenants: "2" },
            },
          });
        default:
          throw new Error("Unexpected request");
      }
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("keeps both status cards and the legacy staging entry available", async () => {
    render(<DZDistroBackups />);
    await screen.findByText("Accepted proof");
    expect(screen.getByRole("heading", { name: "Staging" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Production" })).toBeVisible();
    expect(screen.getAllByText("Unavailable")).toHaveLength(3);
    expect(
      screen.getByRole("link", { name: "Guided staging restore" }),
    ).toHaveAttribute("href", "/database-restore");
  });

  it("lists only backups DZDistro admitted for previews when configured", async () => {
    const answer = fetchBackup.getMockImplementation()!;
    fetchBackup.mockImplementation(async (url, options?: RequestInit) => {
      const response = await answer(url, options);
      if (body(options)) return response;
      const summary = await response.json();
      return {
        ok: true,
        json: async () => ({
          ...summary,
          tenantAdmissionListed: ["production"],
        }),
      };
    });
    render(<DZDistroBackups />);
    fireEvent.click(await screen.findByRole("button", { name: "Production" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Load recent backups" }),
    );
    await screen.findByRole("option", {
      name: new RegExp(snapshotId.slice(0, 12)),
    });
    expect(
      screen.queryByRole("option", {
        name: new RegExp(oldSnapshotId.slice(0, 12)),
      }),
    ).toBeNull();
    expect(
      screen.getByText(
        /DZDistro has admitted for previews \(1 of 2 recent backups\)/,
      ),
    ).toBeTruthy();
    expect(screen.getByText(/find it by full ID/)).toBeTruthy();
  });

  it("lists every backup when no admitted list is configured", async () => {
    render(<DZDistroBackups />);
    fireEvent.click(await screen.findByRole("button", { name: "Production" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Load recent backups" }),
    );
    await screen.findByRole("option", {
      name: new RegExp(oldSnapshotId.slice(0, 12)),
    });
    expect(screen.queryByText(/admitted for previews/)).toBeNull();
  });

  it("allows an older snapshot for rehearsal and hides its tenant preview", async () => {
    render(<DZDistroBackups />);
    await chooseSnapshot(oldSnapshotId);
    expect(
      await screen.findByText(
        /snapshot taken after the tenant identity migration/,
      ),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Preview selected records" }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Run separate-host rehearsal" }),
    );
    expect(await screen.findByText("Import verified")).toBeVisible();
    expect(calls("rehearse")).toEqual([
      {
        action: "rehearse",
        environment: "production",
        snapshotId: oldSnapshotId,
      },
    ]);
  });

  it("matches DZDistro's fixed v1 digests and refuses to reuse an approval on another preview", async () => {
    render(<DZDistroBackups />);
    await chooseSnapshot(snapshotId);
    fireEvent.change(await screen.findByLabelText("Tenant ID"), {
      target: { value: "42" },
    });
    fireEvent.change(screen.getByLabelText("Record ID"), {
      target: { value: "15" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add record" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Preview selected records" }),
    );
    await screen.findByText(selectivePhrase);
    expect(calls("preview")[0]).toEqual({
      action: "preview",
      environment: "production",
      mode: "selective",
      tenantId: "42",
      snapshotId,
      selection: [{ family: "orders", id: "15" }],
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Recovery mode" }), {
      target: { value: "rollback" },
    });
    expect(
      screen.queryByRole("button", { name: "Recover these records" }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Preview tenant rollback" }),
    );
    await screen.findByText(rollbackPhrase);
    const confirmation = screen.getByLabelText("Type the exact confirmation");
    fireEvent.change(confirmation, {
      target: { value: selectivePhrase },
    });
    const apply = screen.getByRole("button", { name: "Roll back this tenant" });
    expect(apply).toBeDisabled();
    fireEvent.change(confirmation, { target: { value: rollbackPhrase } });
    fireEvent.click(apply);
    await waitFor(() =>
      expect(calls("apply")).toEqual([
        {
          action: "apply",
          environment: "production",
          previewId: rollbackPreviewId,
          confirmation: rollbackPhrase,
        },
      ]),
    );
  });

  it("submits a v1 reversal bound to the reversal preview", async () => {
    render(<DZDistroTenantRecovery environment="production" />);
    fireEvent.change(await screen.findByLabelText("Operation ID to reverse"), {
      target: { value: originalOperationId },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview reversal" }));
    await screen.findByText(reversePhrase);
    fireEvent.change(screen.getByLabelText("Type the exact confirmation"), {
      target: { value: reversePhrase },
    });
    fireEvent.click(screen.getByRole("button", { name: "Reverse operation" }));
    await waitFor(() =>
      expect(calls("reverse")).toEqual([
        {
          action: "reverse",
          environment: "production",
          previewId: reversePreviewId,
          confirmation: reversePhrase,
        },
      ]),
    );
  });
});
