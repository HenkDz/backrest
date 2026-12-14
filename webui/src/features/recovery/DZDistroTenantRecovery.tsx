import {
  Badge,
  Box,
  Button,
  chakra,
  Code,
  Field,
  Flex,
  Heading,
  Input,
  NativeSelect,
  SimpleGrid,
  Stack,
  Table,
  Text,
} from "@chakra-ui/react";
import { useEffect, useState, type FormEvent } from "react";
import {
  effectLabel,
  OriginalRecordReader,
  RecoveryPlanReader,
} from "./DZDistroRecoveryPayload";
import {
  at,
  errorText,
  families,
  names,
  numericId,
  operationId,
  refusal,
  request,
  type Capabilities,
  type Environment,
  type Family,
  type Operation,
  type Preview,
  type Selection,
  type Snapshot,
} from "./dzdistroBackupsClient";
import { sha256Hex } from "./dzdistroPayloadClient";
import { TenantFinder } from "./DZDistroTenantFinder";

// A disabled button always says what is missing.
function Missing({ children }: { children: string }) {
  return children ? (
    <Text role="status" color="fg.muted" fontSize="sm">
      {children}
    </Text>
  ) : null;
}

type LoadedPreview = Preview & {
  bridgeVersion: Capabilities["version"];
  confirmationPhrase: string | null;
};

async function confirmationForPreview(
  preview: Preview,
  version: Capabilities["version"],
) {
  const digest =
    version === 2
      ? preview.planDigest
      : await sha256Hex(
          new TextEncoder().encode(
            JSON.stringify([
              preview.id,
              preview.mode,
              preview.tenantId,
              preview.snapshotId,
              preview.changes.map(({ family, id, effect }) => [
                family,
                id,
                effect,
              ]),
              preview.blockers,
            ]),
          ),
        );
  return digest
    ? `${preview.mode === "reverse" ? "REVERSE" : "APPLY"} ${preview.id} ${digest}`
    : null;
}

export function DZDistroTenantRecovery({
  environment,
  snapshot,
}: {
  environment: Environment;
  snapshot?: Snapshot;
}) {
  const [capability, setCapability] = useState<Capabilities | null>(null);
  const [capabilityError, setCapabilityError] = useState("");
  const [mode, setMode] = useState<"selective" | "rollback">("selective");
  const [tenantId, setTenantId] = useState("");
  const [company, setCompany] = useState("");
  const [records, setRecords] = useState<Selection[]>([]);
  const [family, setFamily] = useState<Family>("orders");
  const [recordId, setRecordId] = useState("");
  const [preview, setPreview] = useState<LoadedPreview | null>(null);
  const [verifiedPlanDigest, setVerifiedPlanDigest] = useState("");
  const [statusId, setStatusId] = useState("");
  const [statusBy, setStatusBy] = useState<"previewId" | "operationId">(
    "previewId",
  );
  const [originalOperation, setOriginalOperation] = useState("");
  const [operation, setOperation] = useState<Operation | null>(null);
  const [confirmation, setConfirmation] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    request<Capabilities>(
      { action: "capabilities", environment },
      controller.signal,
    )
      .then((value) => {
        setCapability(value);
        if (value.families.length) setFamily(value.families[0]);
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setCapabilityError(errorText(failure));
      });
    return () => controller.abort();
  }, [environment]);

  function clearPreview() {
    setPreview(null);
    setVerifiedPlanDigest("");
    setConfirmation("");
    setSubmitted(false);
  }

  async function readPreview(reverse: boolean) {
    const source = snapshot;
    if (!reverse && !source?.tenantEligible) return;
    setBusy(true);
    setError("");
    clearPreview();
    setOperation(null);
    try {
      const result = await request<{
        preview: Preview;
        version: Capabilities["version"];
      }>(
        reverse
          ? {
              action: "preview-reverse",
              environment,
              operationId: originalOperation,
            }
          : {
              action: "preview",
              environment,
              mode,
              tenantId,
              snapshotId: source?.id,
              selection: mode === "selective" ? records : [],
            },
      );
      if (result.version !== capability?.version) {
        throw new Error(
          "The recovery bridge version changed. Reload before creating a new preview.",
        );
      }
      const confirmationPhrase = result.preview.ready
        ? await confirmationForPreview(result.preview, result.version).catch(
            (failure) => {
              setError(errorText(failure));
              return null;
            },
          )
        : null;
      setPreview({
        ...result.preview,
        bridgeVersion: result.version,
        confirmationPhrase,
      });
      setStatusBy("previewId");
      setStatusId(result.preview.id);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function checkStatus(id: string) {
    setBusy(true);
    setError("");
    setOperation(null);
    try {
      const result = await request<{ operation?: Operation | null }>({
        action: "status",
        environment,
        [statusBy]: id,
      });
      setOperation(result.operation ?? null);
      if (!result.operation)
        setError("The worker has no recorded operation for this ID.");
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  const phrase = preview?.confirmationPhrase;
  const applyAvailable =
    preview?.ready &&
    Date.parse(preview.expiresAt) > Date.now() &&
    (preview.mode === "reverse"
      ? capability?.reverseEnabled
      : capability?.applyEnabled);
  const planVerified = Boolean(
    preview &&
    (preview.bridgeVersion === 1 ||
      (preview.planDigest && preview.planDigest === verifiedPlanDigest)),
  );
  const canApply = applyAvailable && planVerified && Boolean(phrase);
  async function apply(event: FormEvent) {
    event.preventDefault();
    if (
      !preview ||
      !canApply ||
      !phrase ||
      confirmation !== phrase ||
      submitted ||
      busy
    )
      return;
    setSubmitted(true);
    setBusy(true);
    setError("");
    setOperation(null);
    try {
      const result = await request<{
        operation: Operation;
        version: Capabilities["version"];
      }>({
        action: preview.mode === "reverse" ? "reverse" : "apply",
        environment,
        previewId: preview.id,
        confirmation,
      });
      if (
        result.version !== preview.bridgeVersion ||
        result.operation.previewId !== preview.id ||
        result.operation.tenantId !== preview.tenantId ||
        result.operation.snapshotId !== preview.snapshotId ||
        result.operation.mode !== preview.mode
      ) {
        throw new Error("The operation reply did not match this preview.");
      }
      setOperation(result.operation);
      setConfirmation("");
    } catch (failure) {
      setError(
        `${errorText(failure)} Check the preview ID under operation status before submitting again.`,
      );
    } finally {
      setBusy(false);
    }
  }

  const canPreview = Boolean(
    snapshot?.tenantEligible && capability?.previewEnabled,
  );
  const canSearch = capability?.tenantSearchEnabled === true;
  const typedTenant = tenantId.trim();
  const previewMissing = !typedTenant
    ? canSearch
      ? "Find the company above, or enter its numeric tenant ID, to continue."
      : "Enter the numeric tenant ID to continue."
    : !numericId.test(tenantId)
      ? `“${typedTenant}” is not a tenant ID. A tenant ID is a whole number, such as 42. ${
          canSearch
            ? "Use the search above to find the company by name, email or phone."
            : "A company name cannot be entered here."
        }`
      : mode === "selective" && records.length === 0
        ? "Add at least one record to recover, or choose “Roll back one tenant”."
        : "";
  const recordMissing = !recordId.trim()
    ? "Enter a record ID to add it."
    : !numericId.test(recordId)
      ? "A record ID is a whole number."
      : records.length >= 100
        ? "A preview takes at most 100 records."
        : records.some(
              (record) => record.family === family && record.id === recordId,
            )
          ? "This record is already in the list."
          : "";
  return (
    <Stack
      gap={4}
      p={{ base: 4, md: 6 }}
      borderWidth="1px"
      borderRadius="lg"
      bg="bg.panel"
    >
      <Heading size="md">Tenant recovery · {names[environment]}</Heading>
      {!capability && !capabilityError && (
        <Text role="status">Checking DZDistro recovery capabilities…</Text>
      )}
      {capabilityError && (
        <Text role="alert" color="fg.error">
          {capabilityError}
        </Text>
      )}
      {snapshot && !snapshot.tenantEligible && (
        <Text color="fg.muted">
          Tenant recovery requires a snapshot taken after the tenant identity
          migration and verified for this environment. This snapshot remains
          available for PostgreSQL rehearsal
          {capability?.originalEnabled && " and original record export"}.
        </Text>
      )}
      {capability && !capability.previewEnabled && (
        <Text color="fg.muted">DZDistro previews are currently disabled.</Text>
      )}
      {snapshot && capability?.version === 2 && capability.originalEnabled && (
        <OriginalRecordReader
          key={snapshot.id}
          environment={environment}
          snapshot={snapshot}
        />
      )}
      {canPreview && (
        <chakra.fieldset display="grid" gap={3} disabled={busy}>
          {canSearch && (
            <TenantFinder
              environment={environment}
              onPick={(tenant) => {
                setTenantId(tenant.tenantId);
                setCompany(tenant.name);
                clearPreview();
              }}
            />
          )}
          <SimpleGrid columns={{ base: 1, md: 2 }} gap={3}>
            <Field.Root
              invalid={Boolean(typedTenant) && !numericId.test(tenantId)}
            >
              <Field.Label>Tenant ID</Field.Label>
              <Input
                inputMode="numeric"
                value={tenantId}
                onChange={(event) => {
                  setTenantId(event.target.value);
                  setCompany("");
                  clearPreview();
                }}
              />
              {company && (
                <Field.HelperText>Selected company: {company}</Field.HelperText>
              )}
            </Field.Root>
            <Field.Root>
              <Field.Label>Recovery mode</Field.Label>
              <NativeSelect.Root>
                <NativeSelect.Field
                  value={mode}
                  onChange={(event) => {
                    setMode(
                      event.target.value === "rollback"
                        ? "rollback"
                        : "selective",
                    );
                    clearPreview();
                  }}
                >
                  <option value="selective">Recover selected records</option>
                  <option value="rollback">Roll back one tenant</option>
                </NativeSelect.Field>
                <NativeSelect.Indicator />
              </NativeSelect.Root>
            </Field.Root>
          </SimpleGrid>
          {mode === "selective" && (
            <>
              <Text color="fg.muted" fontSize="sm">
                Supply the record IDs to recover. DZDistro checks the selected
                records and their dependencies against current data.
              </Text>
              {capability?.version === 2 &&
                Boolean(capability.recreateFamilies?.length) && (
                  <Text color="fg.muted" fontSize="sm">
                    Missing confirmed records can be proposed as new linked
                    postings for{" "}
                    {capability.recreateFamilies
                      ?.map((item) => families[item].toLowerCase())
                      .join(", ")}
                    .
                  </Text>
                )}
              <Flex gap={2} align="end" flexWrap="wrap">
                <Field.Root flex="1" minW="10rem">
                  <Field.Label>Record family</Field.Label>
                  <NativeSelect.Root>
                    <NativeSelect.Field
                      value={family}
                      onChange={(event) =>
                        setFamily(event.target.value as Family)
                      }
                    >
                      {capability?.families.map((item) => (
                        <option key={item} value={item}>
                          {families[item]}
                        </option>
                      ))}
                    </NativeSelect.Field>
                    <NativeSelect.Indicator />
                  </NativeSelect.Root>
                </Field.Root>
                <Field.Root flex="1" minW="8rem">
                  <Field.Label>Record ID</Field.Label>
                  <Input
                    inputMode="numeric"
                    value={recordId}
                    onChange={(event) => setRecordId(event.target.value)}
                  />
                </Field.Root>
                <Button
                  variant="outline"
                  disabled={
                    !capability?.families.includes(family) ||
                    !numericId.test(recordId) ||
                    records.length >= 100 ||
                    records.some(
                      (record) =>
                        record.family === family && record.id === recordId,
                    )
                  }
                  onClick={() => {
                    setRecords([...records, { family, id: recordId }]);
                    setRecordId("");
                    clearPreview();
                  }}
                >
                  Add record
                </Button>
              </Flex>
              {(records.length === 0 || recordId.trim() !== "") && (
                <Missing>{recordMissing}</Missing>
              )}
              {records.length > 0 && (
                <Flex gap={2} wrap="wrap">
                  {records.map((record, index) => (
                    <Button
                      size="xs"
                      variant="subtle"
                      key={`${record.family}-${record.id}`}
                      aria-label={`Remove ${families[record.family]} ${record.id}`}
                      onClick={() => {
                        setRecords(records.filter((_, i) => i !== index));
                        clearPreview();
                      }}
                    >
                      {families[record.family]} #{record.id} ×
                    </Button>
                  ))}
                </Flex>
              )}
            </>
          )}
          <Button
            alignSelf="start"
            variant="outline"
            disabled={
              !numericId.test(tenantId) ||
              (mode === "selective" && records.length === 0)
            }
            onClick={() => void readPreview(false)}
          >
            Preview{" "}
            {mode === "selective" ? "selected records" : "tenant rollback"}
          </Button>
          <Missing>{previewMissing}</Missing>
        </chakra.fieldset>
      )}
      {preview && (
        <Stack gap={3} borderTopWidth="1px" pt={4}>
          <Flex justify="space-between" gap={2} wrap="wrap" align="center">
            <Heading size="sm">Preview for tenant {preview.tenantId}</Heading>
            <Badge colorPalette={preview.ready ? "green" : "orange"}>
              {preview.ready ? "Ready" : "Blocked"}
            </Badge>
          </Flex>
          <Text fontSize="sm">
            Snapshot <Code overflowWrap="anywhere">{preview.snapshotId}</Code>
          </Text>
          <Text fontSize="sm">
            Preview ID <Code>{preview.id}</Code> · Expires{" "}
            {at(preview.expiresAt)}
          </Text>
          <Text fontSize="sm">
            Mode{" "}
            {preview.mode === "reverse"
              ? "Reversal"
              : preview.mode === "rollback"
                ? "Tenant rollback"
                : "Selected record recovery"}
          </Text>
          {preview.blockers.map((code) => (
            <Text key={code} color="fg.error">
              {refusal(code)}
            </Text>
          ))}
          {preview.changes.length > 0 && (
            <Table.ScrollArea borderWidth="1px" borderRadius="md">
              <Table.Root size="sm">
                <Table.Header>
                  <Table.Row>
                    <Table.ColumnHeader>Record family</Table.ColumnHeader>
                    <Table.ColumnHeader>Record ID</Table.ColumnHeader>
                    <Table.ColumnHeader>Proposed effect</Table.ColumnHeader>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {preview.changes.map((change, index) => (
                    <Table.Row key={index}>
                      <Table.Cell>{families[change.family]}</Table.Cell>
                      <Table.Cell>{change.id}</Table.Cell>
                      <Table.Cell>
                        {effectLabel(change.effect, change.refusalCodes)}
                        {change.refusalCodes?.map((code) => (
                          <Text key={code} color="fg.error" fontSize="sm">
                            {refusal(code)}
                          </Text>
                        ))}
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table.Root>
            </Table.ScrollArea>
          )}
          {preview.bridgeVersion === 2 && preview.planDigest && (
            <RecoveryPlanReader
              key={preview.id}
              environment={environment}
              preview={preview}
              onVerified={setVerifiedPlanDigest}
            />
          )}
          {applyAvailable && !planVerified && (
            <Text color="fg.muted">
              Load and verify the complete plan to enable confirmation.
            </Text>
          )}
          {preview.ready && !applyAvailable && (
            <Text color="fg.muted">
              Apply is disabled or this preview has expired.
            </Text>
          )}
          {canApply && !submitted && (
            <Box as="form" onSubmit={apply}>
              <Stack gap={3}>
                <Field.Root>
                  <Field.Label>Type the exact confirmation</Field.Label>
                  <Code overflowWrap="anywhere" whiteSpace="normal">
                    {phrase}
                  </Code>
                  <Input
                    autoComplete="off"
                    value={confirmation}
                    onChange={(event) => setConfirmation(event.target.value)}
                  />
                </Field.Root>
                <Button
                  type="submit"
                  alignSelf="start"
                  colorPalette="red"
                  variant="solid"
                  disabled={confirmation !== phrase || busy}
                >
                  {preview.mode === "reverse"
                    ? "Reverse operation"
                    : preview.mode === "rollback"
                      ? "Roll back this tenant"
                      : "Recover these records"}
                </Button>
              </Stack>
            </Box>
          )}
        </Stack>
      )}
      {capability && (
        <chakra.fieldset
          display="grid"
          gap={3}
          disabled={busy}
          borderTopWidth="1px"
          pt={4}
        >
          <Flex gap={2} wrap="wrap" align="end">
            {capability.version === 2 && (
              <Field.Root minW="10rem" flex="1">
                <Field.Label>Look up status by</Field.Label>
                <NativeSelect.Root>
                  <NativeSelect.Field
                    value={statusBy}
                    onChange={(event) => {
                      setStatusBy(
                        event.target.value === "operationId"
                          ? "operationId"
                          : "previewId",
                      );
                      setStatusId("");
                    }}
                  >
                    <option value="previewId">Preview ID</option>
                    <option value="operationId">Operation ID</option>
                  </NativeSelect.Field>
                  <NativeSelect.Indicator />
                </NativeSelect.Root>
              </Field.Root>
            )}
            <Field.Root minW="12rem" flex="1">
              <Field.Label>
                {statusBy === "operationId"
                  ? "Operation ID for status"
                  : "Preview ID for operation status"}
              </Field.Label>
              <Input
                value={statusId}
                onChange={(event) => setStatusId(event.target.value)}
              />
            </Field.Root>
            <Button
              variant="outline"
              disabled={!operationId.test(statusId)}
              onClick={() => void checkStatus(statusId)}
            >
              Check status
            </Button>
          </Flex>
          <Missing>
            {operationId.test(statusId)
              ? ""
              : statusId.trim()
                ? "A preview or operation ID is 32 characters of 0–9 and a–f."
                : "Enter a preview or operation ID to check its status."}
          </Missing>
          {operation && (
            <Box aria-live="polite">
              <Text>
                <Badge textTransform="capitalize">{operation.state}</Badge>{" "}
                Tenant {operation.tenantId} · <Code>{operation.id}</Code>
              </Text>
              {operation.code && (
                <Text color="fg.error">{refusal(operation.code)}</Text>
              )}
              {operation.replacements && operation.replacements.length > 0 && (
                <Table.ScrollArea borderWidth="1px" borderRadius="md" mt={3}>
                  <Table.Root size="sm">
                    <Table.Header>
                      <Table.Row>
                        <Table.ColumnHeader>Original record</Table.ColumnHeader>
                        <Table.ColumnHeader>
                          New linked posting
                        </Table.ColumnHeader>
                      </Table.Row>
                    </Table.Header>
                    <Table.Body>
                      {operation.replacements.map((replacement) => (
                        <Table.Row
                          key={`${replacement.family}-${replacement.id}`}
                        >
                          <Table.Cell>
                            {families[replacement.family]} #{replacement.id}
                          </Table.Cell>
                          <Table.Cell>
                            <Code>
                              {replacement.replacementNumber ??
                                replacement.replacementId}
                            </Code>
                            {replacement.replacementNumber !== null && (
                              <Text fontSize="xs" color="fg.muted">
                                Record ID {replacement.replacementId}
                              </Text>
                            )}
                          </Table.Cell>
                        </Table.Row>
                      ))}
                    </Table.Body>
                  </Table.Root>
                </Table.ScrollArea>
              )}
              {operation.state === "applied" && capability.reverseEnabled && (
                <Button
                  size="xs"
                  variant="plain"
                  onClick={() => {
                    setOriginalOperation(operation.id);
                    clearPreview();
                  }}
                >
                  Use this operation for reversal
                </Button>
              )}
            </Box>
          )}
          {capability.reverseEnabled && (
            <Flex gap={2} wrap="wrap" align="end">
              <Field.Root minW="12rem" flex="1">
                <Field.Label>Operation ID to reverse</Field.Label>
                <Input
                  value={originalOperation}
                  onChange={(event) => {
                    setOriginalOperation(event.target.value);
                    clearPreview();
                  }}
                />
              </Field.Root>
              <Button
                variant="outline"
                disabled={!operationId.test(originalOperation)}
                onClick={() => void readPreview(true)}
              >
                Preview reversal
              </Button>
            </Flex>
          )}
          {capability.reverseEnabled && (
            <Missing>
              {operationId.test(originalOperation)
                ? ""
                : originalOperation.trim()
                  ? "An operation ID is 32 characters of 0–9 and a–f."
                  : "Enter the ID of the applied operation to preview its reversal."}
            </Missing>
          )}
        </chakra.fieldset>
      )}
      {busy && <Text role="status">Waiting for DZDistro recovery…</Text>}
      {error && (
        <Text role="alert" color="fg.error">
          {error}
        </Text>
      )}
    </Stack>
  );
}
