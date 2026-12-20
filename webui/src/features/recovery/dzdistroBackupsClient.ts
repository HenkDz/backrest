import { authenticatedFetch } from "../../api/client";
import { backendUrl } from "../../state/buildcfg";

export const environments = ["staging", "production"] as const;
export type Environment = (typeof environments)[number];
export const names = { staging: "Staging", production: "Production" };
export const families = {
  orders: "Orders",
  invoices: "Invoices",
  payments: "Paired payments",
  stock_movements: "Stock movements",
  customers: "Customers",
} as const;
export type Family = keyof typeof families;
export const recordNames: Record<Family, string> = {
  orders: "Order",
  invoices: "Invoice",
  payments: "Payment",
  stock_movements: "Stock movement",
  customers: "Customer",
};
type Mode = "selective" | "rollback" | "reverse";
export type Selection = { family: Family; id: string };
// A record found by search keeps its number to show. Only the ID is sent.
export type PickedRecord = Selection & { label?: string };
export type RecordMatch = Selection & {
  type: string;
  number: string | null;
  date: string | null;
  party: string | null;
  detail: string | null;
  amount: string | null;
  currency: string | null;
  existsToday: boolean;
  // Recovery already recreated it under a new ID. Left out otherwise.
  recreated?: boolean;
};
type Point = { time: string; snapshot: string };
export type BackupStatus = {
  latest: Point | null;
  next: { time: string; kind: "daily" | "first" } | null;
  restore:
    | ({ state: "verified" } & Point)
    | { state: "running" | "scheduled" | "failed" | "pending" }
    | null;
  unavailable?: boolean;
};
export type Summary = {
  readAt?: string;
  environments: Record<Environment, BackupStatus>;
  recoveryConfigured: boolean;
  tenantConfigured: Environment[];
  tenantAdmissionListed?: Environment[];
};
export type Snapshot = { id: string; time: string; tenantEligible?: boolean };
export type Capabilities = {
  version: 1 | 2;
  previewEnabled: boolean;
  applyEnabled: boolean;
  reverseEnabled: boolean;
  families: Family[];
  originalEnabled?: boolean;
  recreateFamilies?: Family[];
  tenantSearchEnabled?: boolean;
};
export type TenantMatch = {
  tenantId: string;
  name: string;
  slug: string;
  email: string | null;
  phone: string | null;
};
// A company entered by ID has no name to show.
export type Company = { tenantId: string } & Partial<TenantMatch>;
export type RecoveryEffect =
  "recover" | "compensate" | "supersede" | "preserve" | "recreate";
export type Preview = {
  id: string;
  mode: Mode;
  tenantId: string;
  snapshotId: string;
  expiresAt: string;
  ready: boolean;
  blockers: string[];
  changes: (Selection & {
    effect: RecoveryEffect;
    refusalCodes?: string[];
  })[];
  planDigest?: string | null;
};
export type Operation = {
  id: string;
  previewId: string;
  mode: Mode;
  tenantId: string;
  snapshotId: string;
  state: "running" | "applied" | "reversed" | "failed" | "held";
  code?: string;
  replacements?: (Selection & {
    replacementId: string;
    replacementNumber: string | null;
  })[];
};
export type Rehearsal = {
  snapshotId: string;
  verifiedAt: string;
  durationMs: number;
  rowCounts: Record<string, string>;
};

const algiers = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Africa/Algiers",
  dateStyle: "medium",
  timeStyle: "short",
});
export const at = (timestamp: string) => algiers.format(new Date(timestamp));
const algiersShort = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Africa/Algiers",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});
// Leaves the year out while the age makes it obvious, so it fits a phone.
export const atShort = (timestamp: string) =>
  age(timestamp) < 180 * day
    ? algiersShort.format(new Date(timestamp))
    : at(timestamp);
export const snapshotId = /^[a-f0-9]{64}$/;
export const operationId = /^[a-f0-9]{32}$/;
export const numericId = /^[1-9][0-9]{0,18}$/;
// A positive ID that fits the 64-bit column DZDistro stores it in.
export const validId = (value: string) =>
  numericId.test(value) &&
  (value.length < 19 || value <= "9223372036854775807");
const relative = new Intl.RelativeTimeFormat("en-GB");
const minute = 60_000;
export const hour = 60 * minute;
export const day = 24 * hour;
export const age = (timestamp: string) =>
  Math.max(0, Date.now() - Date.parse(timestamp));
export function ago(timestamp: string) {
  const elapsed = age(timestamp);
  if (elapsed < minute) return "just now";
  const [size, unit] =
    elapsed < hour
      ? ([minute, "minute"] as const)
      : elapsed < 2 * day
        ? ([hour, "hour"] as const)
        : ([day, "day"] as const);
  return relative.format(-Math.floor(elapsed / size), unit);
}

const reasons: Record<string, string> = {
  disabled: "This action is switched off in DZDistro.",
  forbidden: "Your account is not allowed to do this in DZDistro.",
  invalid_request:
    "DZDistro did not accept this request. Check the company, backup and record IDs.",
  environment_unavailable:
    "The recovery host has no backup storage for this environment.",
  repository_mismatch:
    "The backup storage is not the one this panel expects, so it was not used.",
  snapshot_unavailable: "This backup is not available in the backup storage.",
  schema_incompatible:
    "This backup is too old for company recovery. It was taken before DZDistro gave each company a permanent identity.",
  tenant_snapshot_boundary_unset:
    "Company recovery is not set up yet. No first usable backup has been recorded.",
  tenant_snapshot_not_admitted:
    "DZDistro has not admitted this backup for previews. Choose one of the listed backups.",
  tenant_snapshot_unverified:
    "The recovery host could not confirm that this backup can be used for company recovery.",
  tenant_identity_mismatch:
    "The company in this backup is not the same company as the one in DZDistro today.",
  dependency_uncovered:
    "It depends on other records that cannot be restored safely with it yet.",
  plan_too_large: "There are too many changes to show in one preview.",
  preview_stale:
    "The data changed after this preview was made. Preview it again.",
  preview_expired: "This preview has expired. Preview it again.",
  confirmation_mismatch: "The confirmation does not match this preview.",
  tenant_busy:
    "Someone or something is working on this company right now. Wait a moment, then try again.",
  reversal_conflict:
    "Newer work on this company conflicts with undoing the restore.",
  operation_held:
    "Recovery is on hold until an operator checks what was changed.",
  rehearsal_busy: "The recovery host is already running a rehearsal.",
  rehearsal_failed: "The recovery host could not complete the rehearsal.",
  record_unavailable:
    "This record was not found for this company in this backup.",
  replacement_writer_unqualified:
    "DZDistro cannot recreate this type of record yet.",
  already_recreated: "This record was already recreated.",
  batch_replacement_unqualified:
    "This record has to be previewed on its own to check whether it can be recreated.",
  search_rate_limited:
    "Too many searches in a short time. Wait a minute, then search again.",
  search_busy:
    "Another search of this backup is still running. Wait a moment, then search again.",
  search_timeout:
    "The search took too long and was stopped. Add a date or more of the number, then search again.",
  bridge_unavailable:
    "The DZDistro recovery bridge did not answer. Try again in a moment.",
};

// Plain words for a stable code. Screens show the raw code under details.
export function refusal(code: string) {
  return Object.hasOwn(reasons, code)
    ? reasons[code]
    : `DZDistro gave this reason: ${code.replaceAll("_", " ")}.`;
}

// Keeps the stable code, when there is one, for the details.
export class RecoveryError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

// The browser could not connect, or something in between answered with a page.
function unreachable(): never {
  throw new RecoveryError(
    "The panel did not answer. Check your connection, then try again.",
  );
}

export async function request<T>(
  data?: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const response = await authenticatedFetch(
    `${backendUrl.replace(/\/$/, "")}/api/dzdistro-backups`,
    {
      signal,
      ...(data && {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      }),
    },
  ).catch(unreachable);
  const result = await response.json().catch(unreachable);
  if (!response.ok) {
    if (
      result.code === "invalid_request" &&
      (data?.action === "read-original" || data?.action === "read-plan") &&
      typeof data.cursor === "string"
    ) {
      throw new Error(
        "The recovery pages could not be continued. Start the read again.",
      );
    }
    if (data?.action === "find-tenants" && result.code === "disabled") {
      throw new RecoveryError(
        "Company search is not switched on for this environment. Enter the company ID below instead.",
        result.code,
      );
    }
    if (data?.action === "find-records" && result.code === "rehearsal_busy") {
      throw new RecoveryError(
        "The test database is busy with a preview, another search or other work. Wait a moment, then search again.",
        result.code,
      );
    }
    if (
      (data?.action === "preview" || data?.action === "find-records") &&
      result.code === "snapshot_unavailable"
    ) {
      throw new RecoveryError(
        "DZDistro has not admitted this backup for previews. Choose another one, or ask for this one to be admitted.",
        result.code,
      );
    }
    if (
      data?.action === "read-original" &&
      result.code === "schema_incompatible"
    ) {
      throw new Error(
        "The worker could not prove ownership of this record in the snapshot schema.",
      );
    }
    throw new RecoveryError(
      result.code ? refusal(result.code) : (result.error ?? "Request failed."),
      result.code,
    );
  }
  return result as T;
}

export const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "Request failed.";
