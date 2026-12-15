import {
  Alert,
  Box,
  Button,
  chakra,
  Code,
  Field,
  Flex,
  Heading,
  Input,
  Skeleton,
  Stack,
  Text,
} from "@chakra-ui/react";
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { OriginalRecordReader } from "./DZDistroRecoveryPayload";
import { companyLabel, CompanyPicker } from "./DZDistroTenantFinder";
import { EarlierRestores } from "./EarlierRestores";
import {
  BackupStep,
  ModeChoice,
  RecordList,
  Step,
  type Backups,
  type Mode,
} from "./RecoveryForm";
import {
  Details,
  EnvironmentBadge,
  Missing,
  Problem,
  Working,
} from "./RecoveryParts";
import {
  OperationResult,
  PreviewResult,
  ResultHeading,
  type LoadedPreview,
} from "./RecoveryResult";
import {
  names,
  request,
  type Capabilities,
  type Company,
  type Environment,
  type Operation,
  type Preview,
  type Selection,
  type Snapshot,
} from "./dzdistroBackupsClient";
import { sha256Hex } from "./dzdistroPayloadClient";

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

const confirmText = {
  selective: {
    title: "Confirm restoring the selected records",
    button: "Restore these records",
  },
  rollback: {
    title: "Confirm restoring everything for this company",
    button: "Restore everything for this company",
  },
  reverse: {
    title: "Confirm undoing this restore",
    button: "Undo this restore",
  },
};

export function DZDistroTenantRecovery({
  environment,
  backups,
  snapshot,
  onSnapshot,
  toolSnapshot = snapshot,
  query,
  onQuery,
  onApplying,
  advanced,
}: {
  environment: Environment;
  backups: Backups;
  snapshot?: Snapshot;
  onSnapshot: (snapshot?: Snapshot) => void;
  // The backup the Advanced tools act on. It need not be usable for previews.
  toolSnapshot?: Snapshot;
  query: string;
  onQuery: (query: string) => void;
  onApplying?: (applying: boolean) => void;
  advanced: (tools: ReactNode) => ReactNode;
}) {
  const [capability, setCapability] = useState<Capabilities | null>(null);
  const [capabilityError, setCapabilityError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  const [mode, setMode] = useState<Mode>("selective");
  const [company, setCompany] = useState<Company>();
  const [records, setRecords] = useState<Selection[]>([]);
  const [loadedPreview, setPreview] = useState<LoadedPreview | null>(null);
  const [verifiedPlanDigest, setVerifiedPlanDigest] = useState("");
  const [operation, setOperation] = useState<Operation | null>(null);
  const [confirmation, setConfirmation] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState<"" | "preview" | "apply" | "status">("");
  const [error, setError] = useState<unknown>(null);
  const [unknownOutcome, setUnknownOutcome] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);

  // A preview only stands for the backup it was made from. Reloading the list
  // can change the selected backup.
  const preview =
    loadedPreview &&
    (submitted ||
      loadedPreview.mode === "reverse" ||
      loadedPreview.snapshotId === snapshot?.id)
      ? loadedPreview
      : null;

  useEffect(() => {
    const controller = new AbortController();
    request<Capabilities>(
      { action: "capabilities", environment },
      controller.signal,
    )
      .then(setCapability)
      .catch((failure) => {
        if (!controller.signal.aborted) setCapabilityError(failure);
      });
    return () => controller.abort();
  }, [environment, attempt]);

  // The result opens below the form, so take the reader to it.
  const resultKey =
    preview && `${preview.id} ${operation?.id} ${operation?.state}`;
  useEffect(() => {
    if (resultKey) heading.current?.focus();
  }, [resultKey]);

  function clearPreview() {
    setPreview(null);
    setOperation(null);
    setVerifiedPlanDigest("");
    setConfirmation("");
    setSubmitted(false);
    setError(null);
    setUnknownOutcome(false);
  }

  async function readPreview(originalOperation?: string) {
    const reverse = originalOperation !== undefined;
    if (busy || (!reverse && (!snapshot?.tenantEligible || !company))) return;
    setBusy("preview");
    clearPreview();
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
              tenantId: company?.tenantId,
              snapshotId: snapshot?.id,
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
              setError(failure);
              return null;
            },
          )
        : null;
      setPreview({
        ...result.preview,
        bridgeVersion: result.version,
        confirmationPhrase,
        backupTime: reverse ? undefined : snapshot?.time,
        company:
          company?.tenantId === result.preview.tenantId
            ? company
            : { tenantId: result.preview.tenantId },
      });
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy("");
    }
  }

  const phrase = preview?.confirmationPhrase;
  const switchedOn =
    preview?.mode === "reverse"
      ? capability?.reverseEnabled
      : capability?.applyEnabled;
  const applyAvailable =
    preview?.ready && Date.parse(preview.expiresAt) > Date.now() && switchedOn;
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
    setBusy("apply");
    onApplying?.(true);
    setError(null);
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
      setError(failure);
      setUnknownOutcome(true);
    } finally {
      setBusy("");
      onApplying?.(false);
    }
  }

  async function checkOutcome() {
    if (!preview || busy) return;
    setBusy("status");
    try {
      const result = await request<{ operation?: Operation | null }>({
        action: "status",
        environment,
        previewId: preview.id,
      });
      setOperation(result.operation ?? null);
      setUnknownOutcome(!result.operation);
      setError(
        result.operation
          ? null
          : "DZDistro has no record of this restore starting.",
      );
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy("");
    }
  }

  const previewMissing = !capability?.previewEnabled
    ? `Previews are switched off for ${names[environment]}.`
    : !company
      ? "Find the company first."
      : !snapshot?.tenantEligible
        ? "This needs a backup that is ready for previews."
        : mode === "selective" && records.length === 0
          ? "Add at least one record, or choose everything for this company."
          : "";
  const result = preview && (
    <PreviewResult
      environment={environment}
      preview={preview}
      originalEnabled={capability?.originalEnabled}
      switchedOn={switchedOn === true}
      submitted={submitted}
      onVerified={setVerifiedPlanDigest}
    />
  );

  const form = capability && (
    <chakra.fieldset disabled={busy !== ""} display="grid" gap={7} minW={0}>
      {!capability.previewEnabled && (
        <Alert.Root status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>
              Previews are switched off for {names[environment]}
            </Alert.Title>
            <Alert.Description>
              DZDistro must switch them on before a company can be restored.
            </Alert.Description>
          </Alert.Content>
        </Alert.Root>
      )}
      <Step number={1} title="Which company?">
        <CompanyPicker
          environment={environment}
          canSearch={capability.tenantSearchEnabled === true}
          company={company}
          onChange={(next) => {
            clearPreview();
            // Record IDs belong to one company.
            setRecords([]);
            setCompany(next);
          }}
          query={query}
          onQuery={onQuery}
        />
      </Step>
      <Step number={2} title="From which backup?">
        <BackupStep
          environment={environment}
          backups={backups}
          snapshot={snapshot}
          onChange={(next) => {
            clearPreview();
            onSnapshot(next);
          }}
        />
      </Step>
      <Step number={3} title="What should come back?">
        <ModeChoice
          mode={mode}
          disabled={busy !== ""}
          onChange={(next) => {
            clearPreview();
            setMode(next);
          }}
        />
        {mode === "selective" && (
          <RecordList
            available={capability.families}
            recreatable={
              capability.version === 2 ? capability.recreateFamilies : undefined
            }
            records={records}
            onChange={(next) => {
              clearPreview();
              setRecords(next);
            }}
          />
        )}
      </Step>
      <Flex gap={3} align="center" wrap="wrap">
        <Button
          size="lg"
          w={{ base: "full", sm: "auto" }}
          disabled={previewMissing !== ""}
          loading={busy === "preview"}
          loadingText="Previewing…"
          onClick={() => void readPreview()}
        >
          Preview in {names[environment]}
        </Button>
        {previewMissing ? (
          <Missing>{previewMissing}</Missing>
        ) : (
          <Text color="fg.muted" fontSize="sm">
            A preview changes nothing.
          </Text>
        )}
      </Flex>
      {busy === "preview" && (
        <Working timed>
          DZDistro is comparing the backup with today’s data. This can take a
          few minutes. Nothing is being changed.
        </Working>
      )}
    </chakra.fieldset>
  );

  const tools = (
    <>
      {toolSnapshot?.tenantEligible && toolSnapshot.id !== snapshot?.id && (
        <Button
          variant="outline"
          alignSelf="start"
          disabled={busy !== ""}
          onClick={() => {
            clearPreview();
            onSnapshot(toolSnapshot);
          }}
        >
          Use this backup for the preview
        </Button>
      )}
      {toolSnapshot &&
        capability?.version === 2 &&
        capability.originalEnabled && (
          <OriginalRecordReader
            key={`${toolSnapshot.id}-${company?.tenantId}`}
            environment={environment}
            snapshot={toolSnapshot}
            company={company}
          />
        )}
      {capability && (
        <chakra.fieldset
          disabled={busy !== ""}
          minW={0}
          borderTopWidth="1px"
          pt={5}
        >
          <EarlierRestores
            environment={environment}
            capability={capability}
            onReverse={(id) => void readPreview(id)}
          />
        </chakra.fieldset>
      )}
    </>
  );

  return (
    <Stack gap={7}>
      {form}
      {!capability &&
        (capabilityError !== null ? (
          <Problem
            title={`Can’t reach ${names[environment]} right now`}
            error={capabilityError}
            onRetry={() => {
              setCapabilityError(null);
              setAttempt(attempt + 1);
            }}
          />
        ) : (
          <Stack gap={3}>
            <Skeleton h="11" aria-hidden />
            <Text role="status" color="fg.muted" fontSize="sm">
              Connecting to DZDistro {names[environment].toLowerCase()}…
            </Text>
          </Stack>
        ))}
      {(preview || error !== null) && (
        <Stack gap={4} borderTopWidth="1px" pt={6}>
          {preview && (
            <ResultHeading ref={heading} environment={environment}>
              {submitted
                ? busy === "apply"
                  ? "In progress"
                  : "What happened"
                : preview.mode === "reverse"
                  ? "What undoing would change"
                  : "What would come back"}
            </ResultHeading>
          )}
          {error !== null && (
            <Problem
              title={
                unknownOutcome
                  ? "It is not certain what happened. Check before trying again."
                  : preview
                    ? undefined
                    : "No preview was made"
              }
              error={error}
              onRetry={unknownOutcome ? () => void checkOutcome() : undefined}
              retryLabel="Check what happened"
              retrying={busy === "status"}
            />
          )}
          {preview && operation && (
            <OperationResult
              environment={environment}
              operation={operation}
              company={preview.company}
              onReverse={
                operation.state === "applied" && capability?.reverseEnabled
                  ? () => void readPreview(operation.id)
                  : undefined
              }
            />
          )}
          {operation?.state === "running" && (
            <Button
              variant="outline"
              alignSelf="start"
              loading={busy === "status"}
              onClick={() => void checkOutcome()}
            >
              Check again
            </Button>
          )}
          {submitted ? (
            <Details label="The preview this was based on">
              <Box pt={2}>{result}</Box>
            </Details>
          ) : (
            result
          )}
          {preview?.ready && switchedOn && !submitted && !applyAvailable && (
            <Text color="fg.muted">
              This preview has expired. Preview it again.
            </Text>
          )}
          {applyAvailable && !submitted && !planVerified && (
            <Text color="fg.muted">
              To go ahead, load the complete plan and check it first. The
              confirmation opens after that.
            </Text>
          )}
          {preview && canApply && !submitted && (
            <Box
              as="form"
              onSubmit={apply}
              borderWidth="1px"
              borderColor="border.error"
              borderRadius="md"
              p={4}
            >
              <Stack gap={3}>
                <Flex gap={2} align="center" wrap="wrap">
                  <Heading as="h4" size="sm">
                    {confirmText[preview.mode].title}
                  </Heading>
                  <EnvironmentBadge environment={environment} />
                </Flex>
                <Text>
                  This changes the {names[environment].toLowerCase()} data of{" "}
                  <chakra.span fontWeight="semibold">
                    {companyLabel(preview.company)}
                  </chakra.span>
                  {preview.mode === "rollback" &&
                    " and replaces work done since the backup"}
                  .
                </Text>
                <Field.Root>
                  <Field.Label>Type the exact confirmation</Field.Label>
                  <Code overflowWrap="anywhere" whiteSpace="normal">
                    {phrase}
                  </Code>
                  <Input
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    fontFamily="mono"
                    value={confirmation}
                    onChange={(event) => setConfirmation(event.target.value)}
                  />
                </Field.Root>
                <Button
                  type="submit"
                  alignSelf="start"
                  colorPalette="red"
                  h="auto"
                  minH={10}
                  py={2}
                  whiteSpace="normal"
                  disabled={confirmation !== phrase || busy !== ""}
                >
                  {confirmText[preview.mode].button} in {names[environment]}
                </Button>
              </Stack>
            </Box>
          )}
          {busy === "apply" && (
            <Working timed>
              DZDistro is changing the {names[environment].toLowerCase()} data.
              Keep this page open.
            </Working>
          )}
        </Stack>
      )}
      {advanced(tools)}
    </Stack>
  );
}
