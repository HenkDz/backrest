import {
  families,
  numericId,
  request,
  snapshotId,
  type Environment,
  type Preview,
  type RecoveryEffect,
  type Selection,
} from "./dzdistroBackupsClient";

const cursorPattern = /^[A-Za-z0-9_-]{1,512}$/;
const chunkBytes = 45 * 1024;
const effects = [
  "recover",
  "compensate",
  "supersede",
  "preserve",
  "recreate",
  null,
] as const;

type ReadScope =
  | {
      action: "read-original";
      tenantId: string;
      snapshotId: string;
      record: Selection;
    }
  | { action: "read-plan"; previewId: string };

type PayloadPage = {
  version: 2;
  environment: Environment;
  digest: string;
  contentBase64: string;
  nextCursor: string | null;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validSelection(value: Record<string, unknown>) {
  return (
    typeof value.family === "string" &&
    Object.hasOwn(families, value.family) &&
    typeof value.id === "string" &&
    numericId.test(value.id)
  );
}

async function readVerifiedPayload(
  environment: Environment,
  scope: ReadScope,
  signal: AbortSignal,
  expectedDigest?: string,
) {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;
  let digest = expectedDigest;
  let length = 0;
  do {
    signal.throwIfAborted();
    const page: PayloadPage = await request<PayloadPage>(
      { ...scope, environment, cursor },
      signal,
    );
    if (
      page.version !== 2 ||
      page.environment !== environment ||
      typeof page.digest !== "string" ||
      !snapshotId.test(page.digest) ||
      (digest !== undefined && digest !== page.digest) ||
      typeof page.contentBase64 !== "string" ||
      page.contentBase64 === "" ||
      page.contentBase64.length > (chunkBytes / 3) * 4 ||
      (page.nextCursor !== null &&
        (typeof page.nextCursor !== "string" ||
          !cursorPattern.test(page.nextCursor) ||
          cursors.has(page.nextCursor)))
    ) {
      throw new Error("The recovery payload pages could not be verified.");
    }
    const binary = atob(page.contentBase64);
    if (binary.length > chunkBytes || btoa(binary) !== page.contentBase64) {
      throw new Error("The recovery payload page encoding is invalid.");
    }
    chunks.push(
      Uint8Array.from(binary, (character) => character.charCodeAt(0)),
    );
    length += binary.length;
    digest = page.digest;
    cursor = page.nextCursor;
    if (cursor !== null) cursors.add(cursor);
  } while (cursor !== null);

  signal.throwIfAborted();
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (!globalThis.crypto?.subtle) {
    throw new Error(
      "Recovery payload verification requires a secure browser connection.",
    );
  }
  const hash = new Uint8Array(
    await globalThis.crypto.subtle.digest("SHA-256", bytes),
  );
  const computed = Array.from(hash, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  signal.throwIfAborted();
  if (computed !== digest) {
    throw new Error("The recovery payload did not match its digest.");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    throw new Error("The verified recovery payload is not valid UTF-8 JSON.");
  }
  if (!isObject(payload))
    throw new Error("The verified recovery payload must be an object.");
  return { payload, bytes, digest: computed };
}

export async function readOriginal(
  environment: Environment,
  scope: Omit<Extract<ReadScope, { action: "read-original" }>, "action">,
  signal: AbortSignal,
) {
  const result = await readVerifiedPayload(
    environment,
    { action: "read-original", ...scope },
    signal,
  );
  const { record, tenantId, snapshotId, businessContents } = result.payload;
  if (
    tenantId !== scope.tenantId ||
    snapshotId !== scope.snapshotId ||
    !isObject(record) ||
    record.family !== scope.record.family ||
    record.id !== scope.record.id ||
    !isObject(businessContents)
  ) {
    throw new Error(
      "The original does not match the requested tenant, snapshot, and record.",
    );
  }
  return { businessContents, bytes: result.bytes, digest: result.digest };
}

export type PlanRecord = Selection & {
  effect: RecoveryEffect;
  refusalCodes: string[];
  original: Record<string, unknown> | null;
  replacement: Record<string, unknown> | null;
  projectedEffects: unknown[];
};

function isPlanRecord(value: unknown): value is PlanRecord {
  return (
    isObject(value) &&
    validSelection(value) &&
    effects.some((effect) => effect === value.effect) &&
    Array.isArray(value.refusalCodes) &&
    value.refusalCodes.every(
      (reason) =>
        typeof reason === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(reason),
    ) &&
    (value.original === null || isObject(value.original)) &&
    (value.replacement === null || isObject(value.replacement)) &&
    (value.effect !== "recreate" ||
      (isObject(value.original) && isObject(value.replacement))) &&
    Array.isArray(value.projectedEffects)
  );
}

export async function readPlan(
  environment: Environment,
  preview: Preview,
  signal: AbortSignal,
) {
  if (!preview.planDigest || !snapshotId.test(preview.planDigest)) {
    throw new Error("This preview has no readable recovery plan.");
  }
  const result = await readVerifiedPayload(
    environment,
    { action: "read-plan", previewId: preview.id },
    signal,
    preview.planDigest,
  );
  const {
    previewId,
    mode,
    tenantId,
    snapshotId: snapshot,
    records,
  } = result.payload;
  if (
    previewId !== preview.id ||
    mode !== preview.mode ||
    tenantId !== preview.tenantId ||
    snapshot !== preview.snapshotId ||
    !Array.isArray(records) ||
    !records.every(isPlanRecord)
  ) {
    throw new Error("The recovery plan does not match this preview.");
  }
  if (preview.ready) {
    const key = (record: Selection & { effect: RecoveryEffect }) =>
      `${record.family}:${record.id}:${record.effect}`;
    const reviewed = new Set(records.map(key));
    if (
      preview.changes.some((change) => !reviewed.has(key(change))) ||
      records.some(
        (record) => record.effect === null || record.refusalCodes.length !== 0,
      )
    ) {
      throw new Error(
        "The recovery plan does not contain all the proposed changes.",
      );
    }
  }
  return { records, digest: result.digest };
}
