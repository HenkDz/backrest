import { Blob as NodeBlob } from "node:buffer";
import { createHash, webcrypto } from "node:crypto";
import { TextDecoder as NodeTextDecoder } from "node:util";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders as render } from "../../test/render";
import { RecoveryHarness } from "./recoveryHarness";

const fetchBackup = vi.hoisted(() => vi.fn());
vi.mock("../../api/client", () => ({ authenticatedFetch: fetchBackup }));

const environment = "production";
const snapshotId = "a".repeat(64);
const previewId = "b".repeat(32);
const operationId = "c".repeat(32);
const snapshot = {
  id: snapshotId,
  time: "2026-12-10T03:00:00Z",
  tenantEligible: true,
};
const scope = {
  version: 2,
  environment,
  tenantId: "42",
  snapshotId,
  repositoryId: "d".repeat(64),
  candidateDigest: "e".repeat(64),
};
const recordKey = { family: "invoices", id: "9" };
const original = {
  scope: { ...scope, ...recordKey },
  record: {
    ...recordKey,
    number: "OLD-9",
    customerLabel: "Établissement test",
  },
};
const changes = [
  { family: "invoices", id: "9", effect: "recreate", refusalCodes: [] },
  { family: "payments", id: "10", effect: "recreate", refusalCodes: [] },
];
const records = changes.map(({ family, id, refusalCodes }) => ({
  family,
  id,
  refusalCodes,
  original: { amount: "9028.50" },
  replacement: {
    payment: { amount: "9028.50" },
    stock: [],
    valuation: [],
    referenceAllocation: "new",
  },
}));

function payload(value: object, boundary?: number) {
  const bytes = Buffer.from(JSON.stringify(value));
  const digest = createHash("sha256").update(bytes).digest("hex");
  const split = boundary ?? Math.floor(bytes.length / 2);
  return {
    bytes,
    digest,
    chunks: [bytes.subarray(0, split), bytes.subarray(split)],
  };
}

function page(
  sample: ReturnType<typeof payload>,
  cursor: string | null,
  corrupt = false,
) {
  const chunk = sample.chunks[cursor === null ? 0 : 1];
  return {
    version: 2,
    environment,
    digest: sample.digest,
    contentBase64: (corrupt && cursor !== null
      ? Buffer.concat([chunk, Buffer.from(" ")])
      : chunk
    ).toString("base64"),
    nextCursor: cursor === null ? "page_2" : null,
  };
}

function calls(action: string) {
  return fetchBackup.mock.calls
    .map(([, options]) => JSON.parse(options.body))
    .filter((request) => request.action === action);
}

function mockV2({
  previewEnabled = true,
  corruptPlan = false,
  incompletePlan = false,
  mode = "selective",
} = {}) {
  const previewChanges =
    mode === "reverse" ? [{ ...changes[0], effect: "compensate" }] : changes;
  const plan = payload({
    scope: { ...scope, previewId, mode },
    actionDigest: "f".repeat(64),
    changes: incompletePlan ? previewChanges.slice(0, 1) : previewChanges,
    records: mode === "reverse" ? records.slice(0, 1) : records,
    blockers: [],
  });
  // The page boundary falls inside a multibyte character.
  const exportSnapshot = payload(
    original,
    Buffer.from(JSON.stringify(original)).indexOf(Buffer.from("É")) + 1,
  );
  const success = (result: object) => ({ ok: true, json: async () => result });
  fetchBackup.mockImplementation(async (_url, options: RequestInit) => {
    const request = JSON.parse(String(options.body));
    switch (request.action) {
      case "capabilities":
        return success({
          version: 2,
          environment,
          previewEnabled,
          applyEnabled: true,
          reverseEnabled: true,
          originalEnabled: true,
          families: ["invoices", "payments"],
          recreateFamilies: ["invoices", "payments"],
        });
      case "read-original":
        return success(page(exportSnapshot, request.cursor));
      case "preview":
      case "preview-reverse":
        return success({
          version: 2,
          preview: {
            id: previewId,
            mode,
            tenantId: "42",
            snapshotId,
            expiresAt: "2099-12-10T03:10:00Z",
            ready: true,
            blockers: [],
            planDigest: plan.digest,
            changes: previewChanges,
          },
        });
      case "read-plan":
        return success(page(plan, request.cursor, corruptPlan));
      case "apply":
      case "status":
        return success({
          version: 2,
          operation: {
            id: operationId,
            previewId,
            mode,
            tenantId: "42",
            snapshotId,
            state: "applied",
            replacements: [
              {
                family: "invoices",
                id: "9",
                replacementId: "19",
                replacementNumber: "FAC-0019",
              },
              {
                family: "payments",
                id: "10",
                replacementId: "cash-20",
                replacementNumber: null,
              },
            ],
          },
        });
      default:
        throw new Error("Unexpected test request");
    }
  });
  return { plan, exportSnapshot };
}

async function previewSelected() {
  fireEvent.change(await screen.findByLabelText("Company ID"), {
    target: { value: "42" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Use this ID" }));
  for (const [family, id] of [
    ["invoices", "9"],
    ["payments", "10"],
  ]) {
    fireEvent.change(screen.getByLabelText("Type of record"), {
      target: { value: family },
    });
    fireEvent.change(screen.getByLabelText("Record ID in DZDistro"), {
      target: { value: id },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add record" }));
  }
  fireEvent.click(
    screen.getByRole("button", { name: "Preview in Production" }),
  );
  return screen.findByRole("button", { name: "Load complete plan" });
}

describe("DZDistro recovery bridge v2", () => {
  beforeEach(() => {
    fetchBackup.mockReset();
    vi.stubGlobal("crypto", webcrypto);
    vi.stubGlobal("TextDecoder", NodeTextDecoder);
  });

  afterEach(() => vi.unstubAllGlobals());

  it("views and exports exact original bytes from a legacy snapshot with preview disabled", async () => {
    const { exportSnapshot } = mockV2({ previewEnabled: false });
    const createObjectURL = vi.fn((_blob: unknown) => "blob:original");
    const linkClick = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    vi.stubGlobal("Blob", NodeBlob);
    class ExportURL extends URL {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = vi.fn();
    }
    vi.stubGlobal("URL", ExportURL);
    try {
      render(
        <RecoveryHarness
          environment={environment}
          snapshot={{ ...snapshot, tenantEligible: false }}
        />,
      );
      fireEvent.change(await screen.findByLabelText("Original company ID"), {
        target: { value: "42" },
      });
      fireEvent.change(screen.getByLabelText("Original record ID"), {
        target: { value: "9" },
      });
      fireEvent.click(screen.getByRole("button", { name: "View original" }));
      expect(await screen.findByText(/Établissement test/)).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Preview in Production" }),
      ).toBeDisabled();
      expect(calls("read-original").map((request) => request.cursor)).toEqual([
        null,
        "page_2",
      ]);
      expect(calls("read-original")[0]).toMatchObject({
        environment,
        tenantId: "42",
        snapshotId,
        record: recordKey,
      });
      fireEvent.click(
        screen.getByRole("button", { name: "Export original JSON" }),
      );
      const blob = createObjectURL.mock.calls[0][0] as NodeBlob;
      expect(blob.type).toBe("application/json");
      expect(Buffer.from(await blob.arrayBuffer())).toEqual(
        exportSnapshot.bytes,
      );
    } finally {
      linkClick.mockRestore();
    }
  });

  it("verifies the whole plan before showing APPLY and displays the assigned number and operation reference", async () => {
    const { plan } = mockV2();
    render(<RecoveryHarness environment={environment} snapshot={snapshot} />);
    const load = await previewSelected();
    expect(
      screen.queryByLabelText("Type the exact confirmation"),
    ).not.toBeInTheDocument();
    fireEvent.click(load);
    const phrase = `APPLY ${previewId} ${plan.digest}`;
    await screen.findByText(phrase);
    expect(screen.getAllByText("Original posting")).toHaveLength(2);
    expect(screen.getAllByText("Proposed replacement")).toHaveLength(2);
    expect(calls("read-plan").map((request) => request.cursor)).toEqual([
      null,
      "page_2",
    ]);
    fireEvent.change(screen.getByLabelText("Type the exact confirmation"), {
      target: { value: phrase },
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: "Restore these records in Production",
      }),
    );
    expect(await screen.findByText("FAC-0019")).toBeVisible();
    expect(screen.getByText("cash-20")).toBeVisible();
    expect(calls("apply")).toEqual([
      { action: "apply", environment, previewId, confirmation: phrase },
    ]);
    expect(screen.getByText("What happened")).toHaveFocus();
    expect(screen.queryByText(/Nothing has been changed/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Preview ID to check"), {
      target: { value: previewId },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check status" }));
    await waitFor(() =>
      expect(screen.getAllByText("FAC-0019")).toHaveLength(2),
    );
    fireEvent.change(screen.getByLabelText("Look up by"), {
      target: { value: "operationId" },
    });
    fireEvent.change(screen.getByLabelText("Operation ID to check"), {
      target: { value: operationId },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check status" }));
    await waitFor(() =>
      expect(calls("status")).toEqual([
        { action: "status", environment, previewId },
        { action: "status", environment, operationId },
      ]),
    );
  });

  it("says the outcome is unknown after a lost reply and checks it by preview ID", async () => {
    const { plan } = mockV2();
    const answer = fetchBackup.getMockImplementation()!;
    fetchBackup.mockImplementation(async (url, options: RequestInit) =>
      JSON.parse(String(options.body)).action === "apply"
        ? {
            ok: false,
            json: async () => ({ error: "The recovery outcome is unknown." }),
          }
        : answer(url, options),
    );
    render(<RecoveryHarness environment={environment} snapshot={snapshot} />);
    fireEvent.click(await previewSelected());
    const phrase = `APPLY ${previewId} ${plan.digest}`;
    fireEvent.change(
      await screen.findByLabelText("Type the exact confirmation"),
      { target: { value: phrase } },
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "Restore these records in Production",
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "It is not certain what happened",
    );
    // The earlier "ready, nothing changed" message would now be wrong.
    expect(screen.queryByText(/Nothing has been changed/)).toBeNull();
    expect(screen.queryByText(/^Ready: /)).toBeNull();
    expect(screen.queryByLabelText("Type the exact confirmation")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Check what happened" }),
    );
    expect(await screen.findByText(/^Restored · /)).toBeVisible();
    expect(calls("apply")).toHaveLength(1);
    expect(calls("status")).toEqual([
      { action: "status", environment, previewId },
    ]);
  });

  it("keeps confirmation unavailable after an otherwise valid page sequence changes the bytes", async () => {
    mockV2({ corruptPlan: true });
    render(<RecoveryHarness environment={environment} snapshot={snapshot} />);
    fireEvent.click(await previewSelected());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "did not match its digest",
    );
    expect(
      screen.queryByLabelText("Type the exact confirmation"),
    ).not.toBeInTheDocument();
    expect(calls("apply")).toHaveLength(0);
  });

  it("rejects a digest-valid plan that omits a proposed change", async () => {
    mockV2({ incompletePlan: true });
    render(<RecoveryHarness environment={environment} snapshot={snapshot} />);
    fireEvent.click(await previewSelected());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "does not contain all the proposed changes",
    );
    expect(
      screen.queryByLabelText("Type the exact confirmation"),
    ).not.toBeInTheDocument();
    expect(calls("apply")).toHaveLength(0);
  });

  it("uses REVERSE with the reversal preview and verified digest", async () => {
    const { plan } = mockV2({ mode: "reverse" });
    render(<RecoveryHarness environment={environment} />);
    fireEvent.change(await screen.findByLabelText("Operation ID to undo"), {
      target: { value: operationId },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview undo" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Load complete plan" }),
    );
    expect(
      await screen.findByText(`REVERSE ${previewId} ${plan.digest}`),
    ).toBeVisible();
  });
});
