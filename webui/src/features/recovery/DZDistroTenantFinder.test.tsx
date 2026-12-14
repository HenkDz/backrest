import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders as render } from "../../test/render";
import { DZDistroTenantRecovery } from "./DZDistroTenantRecovery";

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

async function show(mode: "rollback" | "selective" = "rollback") {
  render(<DZDistroTenantRecovery environment="staging" snapshot={snapshot} />);
  fireEvent.change(await screen.findByLabelText("Recovery mode"), {
    target: { value: mode },
  });
}

describe("DZDistro tenant search and disabled-button reasons", () => {
  beforeEach(() => {
    fetchBackup.mockReset();
  });

  it("says why the preview button is disabled when a company name is typed as the tenant ID", async () => {
    mock({ search: false });
    await show();
    const tenant = await screen.findByLabelText("Tenant ID");
    const preview = screen.getByRole("button", {
      name: "Preview tenant rollback",
    });
    expect(preview).toBeDisabled();
    expect(
      screen.getByText("Enter the numeric tenant ID to continue."),
    ).toBeVisible();
    fireEvent.change(tenant, { target: { value: "Demo" } });
    expect(preview).toBeDisabled();
    expect(
      screen.getByText(
        /“Demo” is not a tenant ID\. A tenant ID is a whole number/,
      ),
    ).toBeVisible();
    expect(screen.queryByLabelText("Find the company")).not.toBeInTheDocument();
    fireEvent.change(tenant, { target: { value: "9223372036854775808" } });
    expect(preview).toBeDisabled();
    expect(
      screen.getByText("This number is larger than any tenant ID."),
    ).toBeVisible();
    fireEvent.change(tenant, { target: { value: " 42 " } });
    expect(tenant).toHaveValue("42");
    expect(preview).toBeEnabled();
    expect(screen.queryByText(/is not a tenant ID/)).not.toBeInTheDocument();
  });

  it("says a selective preview needs a record", async () => {
    mock({ search: false });
    await show("selective");
    fireEvent.change(await screen.findByLabelText("Tenant ID"), {
      target: { value: "42" },
    });
    expect(
      screen.getByRole("button", { name: "Preview selected records" }),
    ).toBeDisabled();
    expect(
      screen.getByText(/Add at least one record to recover/),
    ).toBeVisible();
    expect(screen.getByText("Enter a record ID to add it.")).toBeVisible();
    fireEvent.change(screen.getByLabelText("Record ID"), {
      target: { value: "9" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add record" }));
    expect(screen.getByRole("button", { name: "Add record" })).toBeDisabled();
    expect(screen.getByText("Enter a record ID to add it.")).toBeVisible();
    fireEvent.change(screen.getByLabelText("Record ID"), {
      target: { value: "9" },
    });
    expect(
      screen.getByText("This record is already in the list."),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Preview selected records" }),
    ).toBeEnabled();
  });

  it("finds a company by email or phone and fills in its tenant ID", async () => {
    mock();
    await show();
    const box = await screen.findByLabelText("Find the company");
    const search = screen.getByRole("button", { name: "Search" });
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
    expect(await screen.findByText("Atlas Distribution")).toBeVisible();
    expect(sent("find-tenants")).toEqual([
      {
        action: "find-tenants",
        environment: "staging",
        query: "owner@atlas.example",
      },
    ]);
    expect(
      screen.getByText("atlas · o***@a***.example · ***456 · tenant ID 42"),
    ).toBeVisible();
    expect(screen.getByText("atlas-sud · tenant ID 57")).toBeVisible();
    expect(
      screen.getByText(/Only the first 2 matches are shown/),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Use Atlas Distribution, tenant ID 42",
      }),
    );
    expect(screen.getByLabelText("Tenant ID")).toHaveValue("42");
    expect(
      screen.getByText("Selected company: Atlas Distribution"),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Preview tenant rollback" }),
    ).toBeEnabled();
  });

  it("explains an empty result, a rate limit and a switched-off search", async () => {
    mock({
      find: { ok: true, status: 200, body: { tenants: [], truncated: false } },
    });
    await show();
    fireEvent.change(await screen.findByLabelText("Find the company"), {
      target: { value: "nobody" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText(/No company matches/)).toBeVisible();

    mock({
      find: { ok: false, status: 429, body: { code: "search_rate_limited" } },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText(/Too many searches/)).toBeVisible();

    mock({ find: { ok: false, status: 409, body: { code: "disabled" } } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(
      await screen.findByText(/Company search is not switched on/),
    ).toBeVisible();
  });

  it("says a snapshot that DZDistro has not admitted cannot be previewed", async () => {
    mock();
    await show();
    fireEvent.change(await screen.findByLabelText("Tenant ID"), {
      target: { value: "42" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Preview tenant rollback" }),
    );
    await waitFor(() =>
      expect(
        screen.getByText(/DZDistro has not admitted this snapshot/),
      ).toBeVisible(),
    );
  });
});
