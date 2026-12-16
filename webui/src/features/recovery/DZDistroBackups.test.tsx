import { webcrypto } from "node:crypto";
import { TextEncoder } from "node:util";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders as render } from "../../test/render";
import { DZDistroBackups } from "./DZDistroBackups";
import { RecoveryHarness } from "./recoveryHarness";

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

const showProduction = async () =>
  fireEvent.click(
    await screen.findByRole("button", { name: "Switch to Production" }),
  );
const picker = () =>
  screen.findByRole<HTMLSelectElement>("combobox", {
    name: "Backup to restore from",
  });

function change(patch: {
  summary?: object;
  snapshots?: object[];
  fail?: Record<string, object>;
  preview?: object;
}) {
  const answer = fetchBackup.getMockImplementation()!;
  fetchBackup.mockImplementation(async (url, options?: RequestInit) => {
    const action = body(options)?.action ?? "summary";
    const failure = patch.fail?.[action];
    if (failure) return { ok: false, json: async () => failure };
    const response = await answer(url, options);
    const reply = await response.json();
    if (action === "summary") Object.assign(reply, patch.summary);
    if (action === "snapshots" && patch.snapshots)
      reply.snapshots = patch.snapshots;
    if (action === "preview") Object.assign(reply.preview, patch.preview);
    return { ok: true, json: async () => reply };
  });
  return () => fetchBackup.mockImplementation(answer);
}

async function useCompany(id = "42") {
  fireEvent.change(await screen.findByLabelText("Company ID"), {
    target: { value: id },
  });
  fireEvent.click(screen.getByRole("button", { name: "Use this ID" }));
}
async function chooseEverything() {
  fireEvent.click(
    screen.getByRole("radio", { name: /Everything for this company/ }),
  );
  await waitFor(() =>
    expect(screen.queryByLabelText("Record ID in DZDistro")).toBeNull(),
  );
}
const preview = () =>
  fireEvent.click(
    screen.getByRole("button", { name: "Preview in Production" }),
  );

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

  it("shows both environments' health and keeps the guided staging restore", async () => {
    render(<DZDistroBackups />);
    expect(
      await screen.findByText("Backup status is unavailable"),
    ).toBeVisible();
    const health = within(
      screen.getByRole("region", { name: "Production backup health" }),
    );
    expect(health.getByText("Last backup")).toBeVisible();
    expect(health.getByText(/^Passed /)).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Guided staging restore" }),
    ).toHaveAttribute("href", "/database-restore");
  });

  it("flags a late backup and an old restore test, and leaves fresh ones alone", async () => {
    const before = (days: number) =>
      new Date(Date.now() - days * 24 * 3600_000).toISOString();
    const status = (backup: number, test: number) => ({
      latest: { time: before(backup), snapshot: snapshotId },
      next: null,
      restore: { state: "verified", time: before(test), snapshot: snapshotId },
    });
    change({
      summary: {
        environments: { staging: status(3, 63), production: status(0.5, 10) },
      },
    });
    render(<DZDistroBackups />);
    expect(await screen.findByText("3 days ago, overdue")).toBeVisible();
    expect(screen.getByText("Passed 63 days ago, test again")).toBeVisible();
    expect(screen.getByText("12 hours ago")).toBeVisible();
    expect(screen.getByText("Passed 10 days ago")).toBeVisible();
  });

  it("loads the backups by itself and selects the newest one ready for previews", async () => {
    change({
      snapshots: [
        { id: oldSnapshotId, time: oldTime, tenantEligible: true },
        { id: "9".repeat(64), time: "2026-12-11T03:00:00Z" },
        { id: snapshotId, time, tenantEligible: true },
      ],
    });
    render(<DZDistroBackups />);
    await showProduction();
    const select = await picker();
    expect(select).toHaveValue(snapshotId);
    // The newest backup is not admitted, so it is named but never offered.
    expect(Array.from(select.options, (option) => option.value)).toEqual([
      snapshotId,
      oldSnapshotId,
    ]);
    expect(select.options[0].text).toMatch(/^10 Dec.*ago$/);
    expect(select.options[0].text).not.toContain(snapshotId.slice(0, 12));
    expect(screen.getByText(/Newer backups exist/)).toBeVisible();
  });

  it("says when no backup is ready and offers no preview", async () => {
    change({ snapshots: [{ id: oldSnapshotId, time: oldTime }] });
    render(<DZDistroBackups />);
    await showProduction();
    expect(
      await screen.findByText("No backup is ready for previews"),
    ).toBeVisible();
    await useCompany();
    await chooseEverything();
    expect(
      screen.getByRole("button", { name: "Preview in Production" }),
    ).toBeDisabled();
  });

  it("keeps an older backup reachable for rehearsal without offering it for previews", async () => {
    render(<DZDistroBackups />);
    await showProduction();
    await picker();
    fireEvent.click(screen.getByText("Advanced"));
    fireEvent.change(
      screen.getByRole("combobox", { name: "Backup for these tools" }),
      { target: { value: oldSnapshotId } },
    );
    expect(await picker()).toHaveValue(snapshotId);
    expect(
      screen.queryByRole("button", { name: "Use this backup for the preview" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Run rehearsal" }));
    expect(await screen.findByText("Import verified")).toBeVisible();
    expect(calls("rehearse")).toEqual([
      {
        action: "rehearse",
        environment: "production",
        snapshotId: oldSnapshotId,
      },
    ]);
  });

  it("finds a backup by its full ID and can preview from it when it is ready", async () => {
    render(<DZDistroBackups />);
    await showProduction();
    await picker();
    fireEvent.click(screen.getByText("Advanced"));
    const other = "7".repeat(64);
    change({ snapshots: [{ id: other, time: oldTime, tenantEligible: true }] });
    fireEvent.change(screen.getByLabelText("Full backup ID"), {
      target: { value: other },
    });
    fireEvent.click(screen.getByRole("button", { name: "Find backup" }));
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Use this backup for the preview",
      }),
    );
    expect(await picker()).toHaveValue(other);
    expect(calls("snapshots").at(-1)).toEqual({
      action: "snapshots",
      environment: "production",
      snapshotId: other,
    });
  });

  it("offers a retry when the bridge does not answer, and recovers", async () => {
    const restore = change({
      fail: { capabilities: { code: "bridge_unavailable" } },
    });
    render(<DZDistroBackups />);
    await showProduction();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Can’t reach Production right now");
    expect(alert).toHaveTextContent("bridge did not answer");
    expect(
      screen.queryByRole("button", { name: "Preview in Production" }),
    ).toBeNull();
    restore();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByRole("button", { name: "Preview in Production" }),
    ).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("explains a blocked preview in plain words and keeps the codes in details", async () => {
    change({
      preview: {
        ready: false,
        blockers: ["dependency_uncovered", "some_new_reason"],
        changes: [
          {
            family: "orders",
            id: "15",
            effect: "preserve",
            refusalCodes: ["dependency_uncovered"],
          },
        ],
      },
    });
    render(<DZDistroBackups />);
    await showProduction();
    await useCompany();
    await chooseEverything();
    preview();
    expect(
      await screen.findByText("Blocked: this can’t be restored"),
    ).toBeVisible();
    expect(screen.getByText("Order #15")).toBeVisible();
    // Given beside the record, and not repeated in the summary.
    expect(
      screen.getAllByText(/depends on other records that cannot be restored/),
    ).toHaveLength(1);
    expect(screen.getByText(/some new reason/)).toBeVisible();
    const codes = screen.getByText("dependency_uncovered, some_new_reason");
    expect(codes).not.toBeVisible();
    fireEvent.click(screen.getByText("Technical details"));
    expect(screen.queryByLabelText("Type the exact confirmation")).toBeNull();
  });

  it("matches DZDistro's fixed v1 digests and refuses to reuse an approval on another preview", async () => {
    render(<DZDistroBackups />);
    await showProduction();
    await useCompany();
    await picker();
    fireEvent.change(screen.getByLabelText("Record ID in DZDistro"), {
      target: { value: "15" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add record" }));
    preview();
    await screen.findByText(selectivePhrase);
    expect(calls("preview")[0]).toEqual({
      action: "preview",
      environment: "production",
      mode: "selective",
      tenantId: "42",
      snapshotId,
      selection: [{ family: "orders", id: "15" }],
    });
    await chooseEverything();
    expect(screen.queryByLabelText("Type the exact confirmation")).toBeNull();
    preview();
    await screen.findByText(rollbackPhrase);
    const confirmation = screen.getByLabelText("Type the exact confirmation");
    fireEvent.change(confirmation, {
      target: { value: selectivePhrase },
    });
    const apply = screen.getByRole("button", {
      name: "Restore everything for this company in Production",
    });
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
    render(<RecoveryHarness environment="production" />);
    fireEvent.change(await screen.findByLabelText("Operation ID to undo"), {
      target: { value: originalOperationId },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview undo" }));
    await screen.findByText(reversePhrase);
    fireEvent.change(screen.getByLabelText("Type the exact confirmation"), {
      target: { value: reversePhrase },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Undo this restore in Production" }),
    );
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
