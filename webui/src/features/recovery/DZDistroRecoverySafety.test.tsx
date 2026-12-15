import { webcrypto } from "node:crypto";
import { TextEncoder } from "node:util";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders as render } from "../../test/render";
import { DZDistroBackups } from "./DZDistroBackups";

const fetchBackup = vi.hoisted(() => vi.fn());
vi.mock("../../api/client", () => ({ authenticatedFetch: fetchBackup }));

type Request = Record<string, string>;
type Reply = object | Promise<object>;

const newest = {
  id: "a".repeat(64),
  time: "2026-12-10T03:00:00Z",
  tenantEligible: true,
};
const older = {
  id: "b".repeat(64),
  time: "2026-12-09T03:00:00Z",
  tenantEligible: true,
};
const previewId = "c".repeat(32);
const operationId = "d".repeat(32);
const lost = { error: "The recovery outcome is unknown." };

// Answers by action. A test replaces the ones it is about.
let answers: Record<string, (request: Request) => Reply>;

const previewOf = (request: Request, patch: object = {}) => ({
  version: 1,
  preview: {
    id: previewId,
    mode: request.mode,
    tenantId: request.tenantId,
    snapshotId: request.snapshotId,
    expiresAt: "2099-12-10T03:10:00Z",
    ready: true,
    blockers: [],
    changes: [{ family: "customers", id: "73", effect: "recover" }],
    ...patch,
  },
});
const operationOf = (patch: object = {}) => ({
  version: 1,
  operation: {
    id: operationId,
    previewId,
    mode: "rollback",
    tenantId: "42",
    snapshotId: newest.id,
    state: "applied",
    ...patch,
  },
});
const capabilities = {
  version: 1,
  previewEnabled: true,
  applyEnabled: true,
  reverseEnabled: true,
  families: ["orders", "customers"],
};
const list = (...snapshots: object[]) => {
  answers.snapshots = () => ({ snapshots });
};
function later() {
  let resolve!: (value: object) => void;
  const promise = new Promise<object>((done) => (resolve = done));
  return {
    promise,
    arrive: (value: object) =>
      act(async () => {
        resolve(value);
        await new Promise((done) => setTimeout(done, 20));
      }),
  };
}
const sent = (action: string): Request[] =>
  fetchBackup.mock.calls
    .map(([, options]) => options?.body && JSON.parse(String(options.body)))
    .filter((request) => request?.action === action);

const click = (name: string | RegExp) =>
  fireEvent.click(screen.getByRole("button", { name }));
const backup = () =>
  screen.getByRole<HTMLSelectElement>("combobox", {
    name: "Backup to restore from",
  });
const confirmation = () =>
  screen.queryByLabelText<HTMLInputElement>("Type the exact confirmation");
const restoreButton = () =>
  screen.getByRole("button", {
    name: "Restore everything for this company in Production",
  });

async function open() {
  render(<DZDistroBackups />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Switch to Production" }),
  );
  await screen.findByRole("combobox", { name: "Backup to restore from" });
  await screen.findByLabelText("Company ID");
}
async function choose(id = "42") {
  fireEvent.change(await screen.findByLabelText("Company ID"), {
    target: { value: id },
  });
  click("Use this ID");
  fireEvent.click(
    screen.getByRole("radio", { name: /Everything for this company/ }),
  );
  await waitFor(() =>
    expect(screen.queryByLabelText("Record ID in DZDistro")).toBeNull(),
  );
}
async function typeConfirmation() {
  const phrase = (await screen.findByText(/^APPLY /)).textContent!;
  fireEvent.change(confirmation()!, { target: { value: phrase } });
  expect(restoreButton()).toBeEnabled();
}
async function confirmed() {
  await open();
  await choose();
  click("Preview in Production");
  await typeConfirmation();
}
async function restored() {
  await confirmed();
  fireEvent.click(restoreButton());
  await screen.findByText("What happened");
}
// Waits for the refreshed list, which is the last request answered.
async function refresh() {
  const before = sent("snapshots").length;
  click("Check for newer backups");
  await waitFor(() => expect(sent("snapshots")).toHaveLength(before + 1));
  await act(() => new Promise((done) => setTimeout(done, 20)));
}

const changes: [string, () => void][] = [
  ["company", () => click(/^Change company/)],
  ["backup", () => fireEvent.change(backup(), { target: { value: older.id } })],
  [
    "scope",
    () => fireEvent.click(screen.getByRole("radio", { name: /Selected/ })),
  ],
];

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("TextEncoder", TextEncoder);
  answers = {
    summary: () => ({
      environments: {
        staging: { unavailable: true },
        production: { unavailable: true },
      },
      recoveryConfigured: true,
      tenantConfigured: ["staging", "production"],
    }),
    snapshots: () => ({ snapshots: [newest, older] }),
    capabilities: () => capabilities,
    preview: (request) => previewOf(request),
    apply: () => operationOf(),
    status: () => operationOf(),
  };
  fetchBackup.mockReset();
  fetchBackup.mockImplementation(async (_url, options?: RequestInit) => {
    const request = options?.body ? JSON.parse(String(options.body)) : {};
    const reply = await answers[request.action ?? "summary"](request);
    return {
      ok: !("error" in reply || "code" in reply),
      json: async () => reply,
    };
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("a preview stands only for what is selected", () => {
  it.each(changes)(
    "drops the preview and its confirmation when the %s changes",
    async (_name, change) => {
      await confirmed();
      change();
      await waitFor(() => expect(confirmation()).toBeNull());
      expect(screen.queryByText("What would come back")).toBeNull();
      // The operator made this change, so it is not reported as a problem.
      expect(screen.queryByRole("alert")).toBeNull();
    },
  );

  it("keeps the preview when a newer backup appears", async () => {
    list(older);
    await confirmed();
    list(newest, older);
    await refresh();
    expect(backup().options).toHaveLength(2);
    expect(backup()).toHaveValue(older.id);
    expect(confirmation()!.value).toMatch(/^APPLY /);
    expect(restoreButton()).toBeEnabled();
  });

  it("removes the preview for good, and says so, when its backup may no longer be used", async () => {
    await confirmed();
    list({ ...newest, tenantEligible: false }, older);
    await refresh();
    expect(backup()).toHaveValue(older.id);
    expect(Array.from(backup().options, ({ value }) => value)).toEqual([
      older.id,
    ]);
    expect(confirmation()).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The preview was removed",
    );
    list(newest, older);
    await refresh();
    expect(confirmation()).toBeNull();
    expect(screen.queryByText("What would come back")).toBeNull();
    expect(sent("apply")).toHaveLength(0);
  });

  it.each([
    ["shows it when a newer backup appeared", [newest, older], true],
    [
      "says why it is not shown when its backup may no longer be used",
      [newest, { ...older, tenantEligible: false }],
      false,
    ],
  ])(
    "after a list refresh during a preview, %s",
    async (_name, refreshed, shown) => {
      list(older);
      await open();
      await choose();
      const snapshots = later();
      const preview = later();
      answers.snapshots = () => snapshots.promise;
      answers.preview = () => preview.promise;
      click("Check for newer backups");
      click("Preview in Production");
      await snapshots.arrive({ snapshots: refreshed });
      await preview.arrive(previewOf(sent("preview")[0]));
      if (shown) {
        expect(screen.getByText("What would come back")).toBeVisible();
        expect(backup()).toHaveValue(older.id);
      } else {
        expect(screen.queryByText("What would come back")).toBeNull();
        expect(screen.getByRole("alert")).toHaveTextContent(
          "The preview was removed",
        );
      }
    },
  );
});

describe("the two environments stay apart", () => {
  it("starts empty after a switch", async () => {
    await confirmed();
    click("Switch to Staging");
    expect(await screen.findByLabelText("Company ID")).toHaveValue("");
    expect(screen.queryByText("What would come back")).toBeNull();
    expect(confirmation()).toBeNull();
    expect(
      screen.queryByRole("button", { name: /^Change company/ }),
    ).toBeNull();
  });

  it("ignores a preview that arrives after a switch", async () => {
    await open();
    await choose();
    const preview = later();
    answers.preview = () => preview.promise;
    click("Preview in Production");
    click("Switch to Staging");
    await screen.findByLabelText("Company ID");
    await preview.arrive(previewOf(sent("preview")[0]));
    expect(screen.queryByText("What would come back")).toBeNull();
    expect(confirmation()).toBeNull();
  });

  it("cannot switch while a restore is being sent", async () => {
    await confirmed();
    const apply = later();
    answers.apply = () => apply.promise;
    fireEvent.click(restoreButton());
    expect(
      screen.getByRole("button", { name: "Switch to Staging" }),
    ).toBeDisabled();
    expect(screen.getByText("In progress")).toBeVisible();
    expect(screen.getByText(/^Preview ID, to keep/)).toHaveTextContent(
      previewId,
    );
    await apply.arrive(operationOf());
    expect(
      screen.getByRole("button", { name: "Switch to Staging" }),
    ).toBeEnabled();
    // A finished restore is not shown again after a look at the other one.
    click("Switch to Staging");
    click("Switch to Production");
    expect(screen.queryByText("What happened")).toBeNull();
  });
});

describe("restoring needs every gate open", () => {
  it.each([
    [
      "restoring is switched off",
      () => {
        answers.capabilities = () => ({ ...capabilities, applyEnabled: false });
      },
      /restoring is switched off for Production/,
    ],
    [
      "the preview has expired",
      () => {
        answers.preview = (request) =>
          previewOf(request, { expiresAt: "2020-01-01T00:00:00Z" });
      },
      /This preview has expired/,
    ],
  ])("offers no confirmation when %s", async (_name, arrange, text) => {
    arrange();
    await open();
    await choose();
    click("Preview in Production");
    expect(await screen.findByText(text)).toBeVisible();
    expect(confirmation()).toBeNull();
  });
});

describe("what happened to a restore", () => {
  it.each([
    ["applied", "Restored"],
    ["failed", "Not completed"],
    ["held", "On hold"],
    ["running", "Still running"],
  ])("shows %s as “%s”", async (state, title) => {
    answers.apply = () => operationOf({ state });
    await restored();
    expect(
      screen.getByText(`${title} · Company ID 42 · Production`),
    ).toBeVisible();
    for (const other of [
      "Restored",
      "Not completed",
      "On hold",
      "Still running",
    ])
      if (other !== title)
        expect(screen.queryByText(new RegExp(`^${other} ·`))).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Preview undoing this restore" }) !==
        null,
    ).toBe(state === "applied");
  });

  const mismatches: [string, object][] = [
    ["preview", { previewId: "9".repeat(32) }],
    ["company", { tenantId: "43" }],
    ["backup", { snapshotId: older.id }],
    ["scope", { mode: "selective" }],
  ];
  it.each(mismatches)(
    "does not believe an answer about another %s, from the restore or the check",
    async (_name, patch) => {
      answers.apply = () => operationOf(patch);
      await restored();
      const refused = () => {
        expect(screen.getByRole("alert")).toHaveTextContent(
          /not certain what happened.*did not match this preview/,
        );
        expect(screen.queryByText(/^Restored ·/)).toBeNull();
      };
      refused();
      const status = later();
      answers.status = () => status.promise;
      click("Check what happened");
      await status.arrive(operationOf(patch));
      refused();
    },
  );

  it("does not believe a check answered by another bridge version", async () => {
    answers.apply = () => lost;
    answers.status = () => ({ ...operationOf(), version: 2 });
    await restored();
    click("Check what happened");
    expect(await screen.findByText(/did not match this preview/)).toBeVisible();
    expect(screen.queryByText(/^Restored ·/)).toBeNull();
  });

  const stillOpen = (check: string) => {
    expect(screen.getByRole("button", { name: check })).toBeEnabled();
    expect(screen.getByText(/^Preview ID, to keep/)).toHaveTextContent(
      previewId,
    );
  };

  it.each(changes)(
    "keeps a lost answer, its check and its preview ID when the %s changes",
    async (_name, change) => {
      answers.apply = () => lost;
      await restored();
      change();
      expect(screen.getByRole("alert")).toHaveTextContent(
        "It is not certain what happened",
      );
      expect(screen.getByText(/^The restore for/)).toHaveTextContent(
        "Company ID 42",
      );
      stillOpen("Check what happened");
      click("Check what happened");
      expect(
        await screen.findByText(/^Restored · Company ID 42/),
      ).toBeVisible();
      expect(sent("status")).toEqual([
        { action: "status", environment: "production", previewId },
      ]);
      expect(screen.queryByText(/^Preview ID, to keep/)).toBeNull();
    },
  );

  it.each(changes)(
    "keeps a running restore when the %s changes",
    async (_name, change) => {
      answers.apply = () => operationOf({ state: "running" });
      await restored();
      change();
      expect(screen.getByText(/^Still running ·/)).toBeVisible();
      stillOpen("Check again");
    },
  );

  it("keeps a lost answer when the check fails or finds nothing", async () => {
    answers.apply = () => lost;
    await restored();
    answers.status = () => ({ version: 1 });
    click("Check what happened");
    expect(await screen.findByText(/no record of this restore/)).toBeVisible();
    stillOpen("Check what happened");
    answers.status = () => ({ code: "bridge_unavailable" });
    click("Check what happened");
    expect(await screen.findByText(/bridge did not answer/)).toBeVisible();
    stillOpen("Check what happened");
  });

  it("keeps a lost answer through a switch, and takes a late check to the right environment", async () => {
    answers.apply = () => lost;
    await restored();
    const status = later();
    answers.status = () => status.promise;
    click("Check what happened");
    click("Switch to Staging");
    expect(
      screen.getByText(/outcome of a restore in Production is still open/),
    ).toBeVisible();
    expect(screen.queryByText("What happened")).toBeNull();
    click("Switch to Production");
    stillOpen("Check what happened");
    click("Switch to Staging");
    await status.arrive(operationOf());
    expect(screen.queryByText(/^Restored ·/)).toBeNull();
    expect(screen.queryByText(/is still open/)).toBeNull();
    click("Switch to Production");
    expect(screen.getByText(/^Restored · Company ID 42/)).toBeVisible();
  });

  it("holds back another restore until the open one is checked or dismissed", async () => {
    answers.apply = () => lost;
    await restored();
    click("Preview in Production");
    expect(
      await screen.findByText(/restore above is still open/),
    ).toBeVisible();
    expect(confirmation()).toBeNull();
    stillOpen("Check what happened");
    click("Dismiss, I have kept the preview ID");
    expect(screen.queryByText(/not certain what happened/)).toBeNull();
    expect(screen.queryByText("What happened")).toBeNull();
    expect(confirmation()).toBeVisible();
    expect(sent("apply")).toHaveLength(1);
  });

  it("keeps the operation ID when the preview that would undo it fails", async () => {
    answers["preview-reverse"] = () => ({ code: "bridge_unavailable" });
    await restored();
    click("Preview undoing this restore");
    expect(await screen.findByText("No preview was made")).toBeVisible();
    expect(screen.getByText(operationId)).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Preview undoing this restore" }),
    ).toBeVisible();
    expect(sent("preview-reverse")).toEqual([
      {
        action: "preview-reverse",
        environment: "production",
        operationId,
      },
    ]);
  });
});

describe("a backup found by its full ID", () => {
  const use = () =>
    screen.queryByRole("button", { name: "Use this backup for the preview" });
  async function find(snapshot: { id: string }) {
    answers.snapshots = (request) => ({
      snapshots: request.snapshotId ? [snapshot] : [newest, older],
    });
    fireEvent.change(screen.getByLabelText("Full backup ID"), {
      target: { value: snapshot.id },
    });
    click("Find backup");
    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "Backup for these tools" }),
      ).toHaveValue(snapshot.id),
    );
  }

  it("is no longer offered once the list says it may not be used", async () => {
    await open();
    await find(older);
    expect(use()).not.toBeNull();
    list(newest, { ...older, tenantEligible: false });
    await refresh();
    expect(use()).toBeNull();
  });

  it("is taken out of the picker when the lookup says it may not be used", async () => {
    await confirmed();
    await find({ ...newest, tenantEligible: false } as typeof newest);
    expect(Array.from(backup().options, ({ value }) => value)).toEqual([
      older.id,
    ]);
    expect(confirmation()).toBeNull();
    expect(use()).toBeNull();
  });
});

describe("company search", () => {
  const company = (name: string) => ({
    tenants: [{ tenantId: "42", name, slug: name, email: null, phone: null }],
    truncated: false,
  });

  it("discards the answer to an earlier search", async () => {
    answers.capabilities = () => ({
      ...capabilities,
      tenantSearchEnabled: true,
    });
    const first = later();
    const second = later();
    answers["find-tenants"] = ({ query }) =>
      query === "first" ? first.promise : second.promise;
    render(<DZDistroBackups />);
    const box = await screen.findByLabelText("Find the company");
    const search = async (text: string) => {
      fireEvent.change(box, { target: { value: text } });
      fireEvent.submit(box);
      await waitFor(() =>
        expect(sent("find-tenants").at(-1)?.query).toBe(text),
      );
    };
    await search("first");
    await search("second");
    await first.arrive(company("Wrong company"));
    expect(screen.queryByText("Wrong company")).toBeNull();
    await second.arrive(company("Right company"));
    expect(screen.getAllByText("Right company")[0]).toBeVisible();
    expect(screen.queryByText("Wrong company")).toBeNull();
  });
});
