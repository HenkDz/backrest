import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders as render } from "../../test/render";
import { RecoveryHarness } from "./recoveryHarness";

const fetchBackup = vi.hoisted(() => vi.fn());
vi.mock("../../api/client", () => ({ authenticatedFetch: fetchBackup }));

const snapshot = {
  id: "a".repeat(64),
  time: "2026-12-10T03:00:00Z",
  tenantEligible: true,
};
const matches = [
  {
    tenantId: "42",
    name: "Atlas Distribution",
    slug: "atlas",
    email: "o***@a***.example",
    phone: "***456",
  },
  {
    tenantId: "57",
    name: "Atlas Sud",
    slug: "atlas-sud",
    email: null,
    phone: null,
  },
];

function mock({
  search = true,
  find = { ok: true, status: 200, body: { tenants: matches, truncated: true } },
  preview = { ok: false, status: 409, body: { code: "snapshot_unavailable" } },
}: {
  search?: boolean;
  find?: { ok: boolean; status: number; body: object };
  preview?: { ok: boolean; status: number; body: object };
} = {}) {
  const reply = ({ ok, status, body }: typeof find) => ({
    ok,
    status,
    json: async () => body,
  });
  fetchBackup.mockImplementation(async (_url, options: RequestInit) => {
    const request = JSON.parse(String(options.body));
    switch (request.action) {
      case "capabilities":
        return reply({
          ok: true,
          status: 200,
          body: {
            version: 2,
            environment: "staging",
            previewEnabled: true,
            applyEnabled: false,
            reverseEnabled: false,
            originalEnabled: false,
            families: ["invoices"],
            ...(search && { tenantSearchEnabled: true }),
          },
        });
      case "find-tenants":
        return reply(find);
      case "preview":
        return reply(preview);
      default:
        throw new Error("Unexpected test request");
    }
  });
}

const sent = (action: string) =>
  fetchBackup.mock.calls
    .map(([, options]) => JSON.parse(String(options.body)))
    .filter((request) => request.action === action);

async function show(everything = true) {
  render(<RecoveryHarness environment="staging" snapshot={snapshot} />);
  const choice = await screen.findByRole("radio", {
    name: /Everything for this company/,
  });
  if (everything) fireEvent.click(choice);
}
// Phones hide this button, and jsdom has no width.
const searchButton = () => screen.getByText("Search", { selector: "button" });
const previewButton = () =>
  screen.getByRole("button", { name: "Preview in Staging" });

describe("DZDistro tenant search and disabled-button reasons", () => {
  beforeEach(() => {
    fetchBackup.mockReset();
  });

  it("asks for an ID only when search is off, and says what is wrong with it", async () => {
    mock({ search: false });
    await show();
    const id = await screen.findByLabelText("Company ID");
    const use = screen.getByRole("button", { name: "Use this ID" });
    expect(screen.queryByLabelText("Find the company")).not.toBeInTheDocument();
    expect(previewButton()).toBeDisabled();
    expect(screen.getByText("Find the company first.")).toBeVisible();
    fireEvent.change(id, { target: { value: "Demo" } });
    expect(use).toBeDisabled();
    expect(screen.getByText(/“Demo” is not a company ID/)).toBeVisible();
    fireEvent.change(id, { target: { value: "9223372036854775808" } });
    expect(use).toBeDisabled();
    expect(
      screen.getByText("This number is larger than any company ID."),
    ).toBeVisible();
    fireEvent.change(id, { target: { value: " 42 " } });
    fireEvent.click(use);
    expect(screen.getByText("Company ID 42")).toBeVisible();
    expect(previewButton()).toBeEnabled();
  });

  it("says a preview of selected records needs a record", async () => {
    mock();
    await show(false);
    fireEvent.change(screen.getByLabelText("Company ID"), {
      target: { value: "42" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Use this ID" }));
    expect(previewButton()).toBeDisabled();
    expect(screen.getByText(/Add at least one record/)).toBeVisible();
    fireEvent.click(screen.getByText("Know the record ID?"));
    const record = screen.getByLabelText("Record ID in DZDistro");
    fireEvent.change(record, { target: { value: "FAC-9" } });
    expect(screen.getByRole("button", { name: "Add record" })).toBeDisabled();
    expect(screen.getByText(/not the number printed/)).toBeVisible();
    fireEvent.change(record, { target: { value: "9" } });
    fireEvent.click(screen.getByRole("button", { name: "Add record" }));
    expect(previewButton()).toBeEnabled();
    fireEvent.change(record, { target: { value: "9" } });
    expect(
      screen.getByText("This record is already in the list."),
    ).toBeVisible();
    // Record IDs belong to one company, so changing it empties the list.
    fireEvent.click(screen.getByRole("button", { name: /^Change company/ }));
    expect(
      screen.queryByRole("button", { name: "Remove Invoice 9" }),
    ).toBeNull();
  });

  it("finds a company by name, email or phone and uses it without showing an ID", async () => {
    mock();
    await show();
    const box = await screen.findByLabelText("Find the company");
    const search = searchButton();
    fireEvent.change(box, { target: { value: "at" } });
    expect(search).toBeDisabled();
    expect(screen.getByText(/Type at least 3 characters/)).toBeVisible();
    fireEvent.change(box, { target: { value: "😀a" } });
    expect(search).toBeDisabled();
    fireEvent.change(box, { target: { value: "atlas\tsud" } });
    expect(search).toBeDisabled();
    expect(screen.getByText(/Remove tabs and line breaks/)).toBeVisible();
    fireEvent.change(box, { target: { value: "  owner@atlas.example " } });
    fireEvent.click(search);
    expect(
      await screen.findByText("atlas · o***@a***.example · ***456"),
    ).toBeVisible();
    expect(sent("find-tenants")).toEqual([
      {
        action: "find-tenants",
        environment: "staging",
        query: "owner@atlas.example",
      },
    ]);
    expect(screen.getByText("atlas-sud")).toBeVisible();
    expect(
      screen.getByText(/Only the first 2 matches are shown/),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: /^Atlas Distribution/ }),
    );
    expect(
      screen.getByRole("button", {
        name: "Change company, now Atlas Distribution",
      }),
    ).toHaveFocus();
    fireEvent.click(previewButton());
    await waitFor(() => expect(sent("preview")).toHaveLength(1));
    expect(sent("preview")[0]).toMatchObject({
      tenantId: "42",
      mode: "rollback",
      snapshotId: snapshot.id,
      selection: [],
    });
  });

  it("searches once after typing stops", async () => {
    mock();
    await show();
    const box = await screen.findByLabelText("Find the company");
    for (const value of ["atl", "atla", "atlas"])
      fireEvent.change(box, { target: { value } });
    expect(await screen.findByText("Atlas Sud")).toBeVisible();
    expect(sent("find-tenants").map(({ query }) => query)).toEqual(["atlas"]);
  });

  it("explains an empty result, a rate limit and a switched-off search", async () => {
    mock({
      find: { ok: true, status: 200, body: { tenants: [], truncated: false } },
    });
    await show();
    fireEvent.change(await screen.findByLabelText("Find the company"), {
      target: { value: "nobody" },
    });
    fireEvent.click(searchButton());
    expect(await screen.findByText(/No company matches/)).toBeVisible();

    mock({
      find: { ok: false, status: 429, body: { code: "search_rate_limited" } },
    });
    fireEvent.click(searchButton());
    expect(await screen.findByText(/Too many searches/)).toBeVisible();

    mock({ find: { ok: false, status: 409, body: { code: "disabled" } } });
    fireEvent.click(searchButton());
    expect(
      await screen.findByText(/Company search is not switched on/),
    ).toBeVisible();
  });

  it("says a snapshot that DZDistro has not admitted cannot be previewed", async () => {
    mock();
    await show();
    fireEvent.change(await screen.findByLabelText("Company ID"), {
      target: { value: "42" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Use this ID" }));
    fireEvent.click(previewButton());
    await waitFor(() =>
      expect(
        screen.getByText(/DZDistro has not admitted this backup/),
      ).toBeVisible(),
    );
  });
});
