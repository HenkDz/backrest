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

export async function sha256Hex(bytes: Uint8Array<ArrayBuffer>) {
  if (!globalThis.crypto?.subtle) {
    throw new Error(
      "Recovery verification requires a secure browser connection.",
    );
  }
  const hash = new Uint8Array(
    await globalThis.crypto.subtle.digest("SHA-256", bytes),
  );
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

function validSelection(value: Record<string, unknown>) {
  return (
    typeof value.family === "string" &&
    Object.hasOwn(families, value.family) &&
    typeof value.id === "string" &&
    numericId.test(value.id)
  );
}

function isScope(
  value: unknown,
  environment: Environment,
  tenantId: string,
  snapshot: string,
): value is Record<string, unknown> {
  return (
    isObject(value) &&
    value.version === 2 &&
    value.environment === environment &&
    value.tenantId === tenantId &&
    value.snapshotId === snapshot &&
    typeof value.repositoryId === "string" &&
    snapshotId.test(value.repositoryId) &&
    typeof value.candidateDigest === "string" &&
    snapshotId.test(value.candidateDigest)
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
  const computed = await sha256Hex(bytes);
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
  const { record, scope: source } = result.payload;
  if (
    !isScope(source, environment, scope.tenantId, scope.snapshotId) ||
    source.family !== scope.record.family ||
    source.id !== scope.record.id ||
    !isObject(record) ||
    record.family !== scope.record.family ||
    record.id !== scope.record.id
  ) {
    throw new Error(
      "The original does not match the requested tenant, snapshot, and record.",
    );
  }
  return {
    businessContents: record,
    bytes: result.bytes,
    digest: result.digest,
  };
}

type PlanChange = Selection & {
  effect: RecoveryEffect;
  refusalCodes: string[];
};

type PostingDetails = Selection & {
  refusalCodes: string[];
  original: Record<string, unknown> | null;
  replacement: Record<string, unknown> | null;
  projectedEffects?: unknown[];
};

function isCodeList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every(
      (code) => typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(code),
    )
  );
}

function isPlanChange(value: unknown): value is PlanChange {
  return (
    isObject(value) &&
    validSelection(value) &&
    effects.some((effect) => effect === value.effect) &&
    isCodeList(value.refusalCodes)
  );
}

function isPostingDetails(value: unknown): value is PostingDetails {
  return (
    isObject(value) &&
    validSelection(value) &&
    isCodeList(value.refusalCodes) &&
    (value.original === null || isObject(value.original)) &&
    (value.replacement === null || isObject(value.replacement)) &&
    (value.projectedEffects === undefined ||
      Array.isArray(value.projectedEffects))
  );
}

function sameCodes(left: string[], right: string[]) {
  const sortedRight = [...right].sort();
  return (
    left.length === right.length &&
    [...left].sort().every((code, index) => code === sortedRight[index])
  );
}

const recordKey = (record: Selection) => `${record.family}:${record.id}`;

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
  const { scope, actionDigest, changes, records, blockers } = result.payload;
  if (
    !isScope(scope, environment, preview.tenantId, preview.snapshotId) ||
    scope.previewId !== preview.id ||
    scope.mode !== preview.mode ||
    (preview.ready &&
      (typeof actionDigest !== "string" || !snapshotId.test(actionDigest))) ||
    !Array.isArray(changes) ||
    !changes.every(isPlanChange) ||
    !Array.isArray(records) ||
    !records.every(isPostingDetails) ||
    !isCodeList(blockers) ||
    !sameCodes(blockers, preview.blockers)
  ) {
    throw new Error("The recovery plan does not match this preview.");
  }
  const verifiedChanges = new Map(
    changes.map((change) => [recordKey(change), change]),
  );
  if (
    changes.length !== preview.changes.length ||
    verifiedChanges.size !== changes.length ||
    preview.changes.some((change) => {
      const verified = verifiedChanges.get(recordKey(change));
      return (
        !verified ||
        change.effect !== verified.effect ||
        !sameCodes(change.refusalCodes ?? [], verified.refusalCodes)
      );
    })
  ) {
    throw new Error(
      "The recovery plan does not contain all the proposed changes.",
    );
  }
  const postings = new Map(
    records.map((record) => [recordKey(record), record]),
  );
  if (
    postings.size !== records.length ||
    records.some((record) => {
      const change = verifiedChanges.get(recordKey(record));
      return !change || !sameCodes(record.refusalCodes, change.refusalCodes);
    }) ||
    changes.some((change) => {
      const detail = postings.get(recordKey(change));
      return (
        change.effect === "recreate" &&
        (!detail?.original || !detail.replacement)
      );
    })
  ) {
    throw new Error(
      "The recovery plan does not contain the matching posting details.",
    );
  }
  return {
    records: changes.map((change) => ({
      ...change,
      posting: postings.get(recordKey(change)),
    })),
    digest: result.digest,
  };
}
