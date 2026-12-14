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
type Mode = "selective" | "rollback" | "reverse";
export type Selection = { family: Family; id: string };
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
export const snapshotId = /^[a-f0-9]{64}$/;
export const operationId = /^[a-f0-9]{32}$/;
export const numericId = /^[1-9][0-9]{0,18}$/;
// A positive ID that fits the 64-bit column DZDistro stores it in.
export const validId = (value: string) =>
  numericId.test(value) &&
  (value.length < 19 || value <= "9223372036854775807");
export const restoreLabels = {
  running: "Proof running",
  scheduled: "Proof scheduled",
  failed: "Proof failed",
  pending: "No accepted proof",
};
const errors: Record<string, string> = {
  disabled: "The DZDistro worker has disabled this action.",
  forbidden: "The recovery worker did not authorize this operator.",
  invalid_request: "Check the selected recovery point and record IDs.",
  environment_unavailable:
    "This environment has no repository on the recovery host.",
  repository_mismatch:
    "The repository identity differs from the recovery configuration.",
  snapshot_unavailable:
    "This snapshot is unavailable in the configured repository.",
  schema_incompatible:
    "The snapshot schema is incompatible. Tenant recovery requires the tenant identity migration.",
  tenant_snapshot_boundary_unset:
    "Tenant recovery needs a verified first snapshot after the tenant identity migration.",
  tenant_snapshot_not_admitted:
    "DZDistro has not admitted this backup for previews. Choose one of the listed backups.",
  tenant_snapshot_unverified:
    "The recovery host could not verify that this snapshot is eligible for tenant recovery.",
  tenant_identity_mismatch:
    "The tenant identity differs between this snapshot and the current database.",
  dependency_uncovered:
    "The plan has dependencies outside this version’s supported recovery scope.",
  plan_too_large: "The complete set of changes exceeds the preview limit.",
  preview_stale: "The data or recovery scope changed. Create a fresh preview.",
  preview_expired: "The approval window expired. Create a fresh preview.",
  confirmation_mismatch: "The confirmation does not match this preview.",
  tenant_busy: "A writer or recovery operation is holding this tenant.",
  reversal_conflict:
    "New work conflicts with reversal. Review the tenant’s current state.",
  operation_held:
    "Recovery is held for operator reconciliation. Check its recorded status.",
  rehearsal_busy: "The separate recovery host is already running a rehearsal.",
  rehearsal_failed:
    "The separate host could not complete the PostgreSQL rehearsal.",
  record_unavailable:
    "This record is unavailable for the selected tenant and snapshot.",
  replacement_writer_unqualified:
    "DZDistro has not qualified a replacement writer for this record family.",
  already_recreated: "This original already has a linked replacement.",
  batch_replacement_unqualified:
    "Preview this record on its own to check whether it can be recreated.",
  search_rate_limited:
    "Too many searches in a short time. Wait a minute, then search again.",
  bridge_unavailable:
    "The DZDistro recovery bridge did not answer. Try again in a moment.",
};

export function refusal(code: string) {
  return Object.hasOwn(errors, code)
    ? errors[code]
    : `Recovery worker reported ${code}.`;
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
  );
  const result = await response.json();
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
      throw new Error(
        "Company search is not switched on for this environment. Enter the numeric tenant ID instead.",
      );
    }
    if (data?.action === "preview" && result.code === "snapshot_unavailable") {
      throw new Error(
        "DZDistro has not admitted this snapshot for tenant recovery. Select the admitted snapshot, or ask for this one to be admitted.",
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
    throw new Error(
      result.code ? refusal(result.code) : (result.error ?? "Request failed."),
    );
  }
  return result as T;
}

export const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "Request failed.";
