import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders as render } from "../../test/render";
import { parseAmount } from "./RecordSearch";
import { RecoveryHarness } from "./recoveryHarness";

const fetchBackup = vi.hoisted(() => vi.fn());
vi.mock("../../api/client", () => ({ authenticatedFetch: fetchBackup }));

const snapshot = {
  id: "a".repeat(64),
  time: "2026-12-10T03:00:00Z",
  tenantEligible: true,
};
const invoice = {
  family: "invoices",
  id: "9007199254740993",
  type: "invoice",
  number: "FA-2026-0042",
  date: "2026-11-30T23:59:59+01:00",
  party: "Épicerie El Baraka",
  detail: null,
  amount: "1190.00",
  currency: "DZD",
  existsToday: false,
};
const matches = [
  invoice,
  { ...invoice, id: "8", number: "FA-2026-0142", existsToday: true },
];
type Answer = { status: number; body: object } | Promise<never>;

function mock(find: Answer, capabilities: object = {}) {
  fetchBackup.mockImplementation(async (_url, options: RequestInit) => {
    const request = JSON.parse(String(options.body));
    const { status, body } =
      request.action === "capabilities"
        ? {
            status: 200,
            body: {
              version: 2,
              environment: "staging",
              previewEnabled: true,
              applyEnabled: false,
              reverseEnabled: false,
              originalEnabled: false,
              tenantSearchEnabled: true,
              families: ["invoices", "payments", "stock_movements"],
              ...capabilities,
            },
          }
        : request.action === "find-records"
          ? await find
          : { status: 409, body: { code: "tenant_busy" } };
    return { ok: status === 200, status, json: async () => body };
  });
}
const sent = (action: string) =>
  fetchBackup.mock.calls
    .map(([, options]) => JSON.parse(String(options.body)))
    .filter((request) => request.action === action);

const fill = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const findButton = () => screen.getByRole("button", { name: "Find records" });
const previewButton = () =>
  screen.getByRole("button", { name: "Preview in Staging" });

async function show() {
  render(<RecoveryHarness environment="staging" snapshot={snapshot} />);
  fireEvent.change(await screen.findByLabelText("Company ID"), {
    target: { value: "42" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Use this ID" }));
}

describe("DZDistro record search", () => {
  // A returned mock would run as cleanup.
  beforeEach(() => {
    fetchBackup.mockReset();
  });

  it("finds a record by its number and previews it with the ID alone", async () => {
    mock({ status: 200, body: { records: matches, truncated: true } });
    await show();
    expect(findButton()).toBeDisabled();
    fill("Document number", " 0042 ");
    fireEvent.click(findButton());

    const row = await screen.findByRole("button", {
      name: /^Invoice FA-2026-0042/,
    });
    expect(row).toHaveTextContent("Missing today");
    expect(row).toHaveTextContent(
      "30 Nov 2026, 23:59 · Épicerie El Baraka · 1,190.00 DZD",
    );
    expect(
      screen.getByRole("button", { name: /^Invoice FA-2026-0142/ }),
    ).toHaveTextContent("Still exists");
    expect(
      screen.getByText(/Only the first 2 matches are shown/),
    ).toBeVisible();
    expect(sent("find-records")).toEqual([
      {
        action: "find-records",
        environment: "staging",
        tenantId: "42",
        snapshotId: snapshot.id,
        search: {
          family: "invoices",
          text: "0042",
          from: null,
          to: null,
          amount: null,
        },
      },
    ]);

    fireEvent.click(row);
    expect(row).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByRole("button", { name: "Remove Invoice FA-2026-0042" }),
    ).toBeVisible();
    fireEvent.click(previewButton());
    await waitFor(() => expect(sent("preview")).toHaveLength(1));
    expect(sent("preview")[0]).toEqual({
      action: "preview",
      environment: "staging",
      mode: "selective",
      tenantId: "42",
      snapshotId: snapshot.id,
      selection: [{ family: "invoices", id: "9007199254740993" }],
    });
  });

  it("says when recovery already recreated a record", async () => {
    mock({
      status: 200,
      body: { records: [{ ...invoice, recreated: true }], truncated: false },
    });
    await show();
    fill("Document number", "0042");
    fireEvent.click(findButton());

    const row = await screen.findByRole("button", {
      name: /^Invoice FA-2026-0042/,
    });
    expect(row).toHaveTextContent("Already recreated");
    expect(row).not.toHaveTextContent("Missing today");
  });

  it("searches one day or a range, and an amount only where there is one", async () => {
    mock({ status: 200, body: { records: [], truncated: false } });
    await show();
    fill("Date", "2026-11-30");
    fill("Amount", "1 190,5");
    fireEvent.click(findButton());
    expect(await screen.findByText(/Nothing in this backup/)).toBeVisible();
    expect(sent("find-records")[0].search).toEqual({
      family: "invoices",
      text: null,
      from: "2026-11-30",
      to: "2026-11-30",
      amount: "1190.5",
    });
    fill("Until (optional)", "2026-11-29");
    expect(findButton()).toBeDisabled();
    expect(screen.getByText(/end date is before/)).toBeVisible();
    fill("Until (optional)", "2026-12-02");
    fill("Type of record", "stock_movements");
    expect(screen.queryByLabelText("Amount")).toBeNull();
    fireEvent.click(findButton());
    await waitFor(() => expect(sent("find-records")).toHaveLength(2));
    expect(sent("find-records")[1].search).toMatchObject({
      to: "2026-12-02",
      amount: null,
    });
  });

  it("never guesses what a thousands separator means", () => {
    expect(
      ["1190", "1190.50", "1 190,5", "0,05", "007"].map(parseAmount),
    ).toEqual(["1190", "1190.50", "1190.5", "0.05", "7"]);
    expect(
      ["1,190", "1.190,50", "-5", "0", "abc", "1e3"].map(parseAmount),
    ).toEqual([null, null, null, null, null, null]);
  });

  it("holds the preview back while the test database is searching", async () => {
    mock(new Promise<never>(() => {}));
    await show();
    fireEvent.change(screen.getByLabelText("Record ID in DZDistro"), {
      target: { value: "9" },
    });
    fireEvent.click(screen.getByText("Add record", { selector: "button" }));
    expect(previewButton()).toBeEnabled();
    fill("Document number", "0042");
    fireEvent.click(findButton());
    expect(await screen.findByText(/Searching the backup/)).toBeVisible();
    expect(previewButton()).toBeDisabled();
    expect(screen.getByText("Wait for the search to finish.")).toBeVisible();
    // Another company ends the search and its place.
    fireEvent.click(screen.getByRole("button", { name: /^Change company/ }));
    await waitFor(() =>
      expect(screen.queryByText(/Searching the backup/)).toBeNull(),
    );
    const [, options] = fetchBackup.mock.calls.at(-1)!;
    expect(options.signal.aborted).toBe(true);
  });

  it("falls back to the record ID when the bridge has no record search", async () => {
    mock({ status: 409, body: { code: "disabled" } });
    await show();
    fill("Document number", "0042");
    fireEvent.click(findButton());
    expect(
      await screen.findByText(/does not offer record search yet/),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Find records" })).toBeNull();
    expect(screen.getByLabelText("Record ID in DZDistro")).toBeVisible();
  });

  it("keeps the search and explains a busy test database", async () => {
    mock({ status: 409, body: { code: "rehearsal_busy" } });
    await show();
    fill("Document number", "0042");
    fireEvent.click(findButton());
    expect(await screen.findByText(/test database is busy/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  });

  it("does not offer search when company search is switched off", async () => {
    mock(new Promise<never>(() => {}), { tenantSearchEnabled: undefined });
    await show();
    expect(screen.queryByRole("button", { name: "Find records" })).toBeNull();
    expect(screen.getByLabelText("Record ID in DZDistro")).toBeVisible();
  });
});
