import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders as render } from "../../test/render";
import { DZDistroBackups } from "./DZDistroBackups";

const fetchBackup = vi.hoisted(() => vi.fn());
vi.mock("../../api/client", () => ({ authenticatedFetch: fetchBackup }));

const snapshotId = "a".repeat(64);
const oldSnapshotId = "b".repeat(64);
const previewId = "c".repeat(32);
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
          return success({
            version: 1,
            preview: {
              id: previewId,
              mode: request.mode,
              snapshotId,
              tenantId: "42",
              expiresAt: "2099-12-10T03:10:00Z",
              ready: true,
              blockers: [],
              changes: [
                {
                  family: "orders",
                  id: "15",
                  effect: request.mode === "rollback" ? "supersede" : "recover",
                },
              ],
            },
          });
        case "apply":
          return success({
            version: 1,
            operation: {
              id: "d".repeat(32),
              previewId,
              mode: "rollback",
              tenantId: "42",
              snapshotId,
              state: "applied",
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

  it("uses separate tenant and snapshot confirmation for selected records and rollback", async () => {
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
    await screen.findByText(`RECOVER 42 ${snapshotId}`);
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
    const phrase = `ROLL BACK 42 ${snapshotId}`;
    await screen.findByText(phrase);
    const confirmation = screen.getByLabelText("Type the exact confirmation");
    fireEvent.change(confirmation, {
      target: { value: `RECOVER 42 ${snapshotId}` },
    });
    const apply = screen.getByRole("button", { name: "Roll back this tenant" });
    expect(apply).toBeDisabled();
    fireEvent.change(confirmation, { target: { value: phrase } });
    fireEvent.click(apply);
    await waitFor(() =>
      expect(calls("apply")).toEqual([
        {
          action: "apply",
          environment: "production",
          previewId,
          confirmation: phrase,
        },
      ]),
    );
  });
});
