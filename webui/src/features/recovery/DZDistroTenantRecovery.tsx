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
import { EnvironmentBadge, Missing, Problem, Working } from "./RecoveryParts";
import {
  PreviewResult,
  ResultHeading,
  type LoadedPreview,
} from "./RecoveryResult";
import {
  operationFor,
  RestoreOutcome,
  unsettled,
  type OnRestore,
  type OperationReply,
  type Restore,
} from "./RestoreOutcome";
import {
  names,
  request,
  type Capabilities,
  type Company,
  type Environment,
  type Preview,
  type PickedRecord,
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
  restore,
  onRestore,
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
  // Kept outside this form, so an open outcome outlives every change to it.
  restore: Restore | null;
  onRestore: OnRestore;
  onApplying?: (applying: boolean) => void;
  advanced: (tools: ReactNode) => ReactNode;
}) {
  const [capability, setCapability] = useState<Capabilities | null>(null);
  const [capabilityError, setCapabilityError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  const [mode, setMode] = useState<Mode>("selective");
  const [company, setCompany] = useState<Company>();
  const [records, setRecords] = useState<PickedRecord[]>([]);
  const [loadedPreview, setPreview] = useState<LoadedPreview | null>(null);
  const [verifiedPlanDigest, setVerifiedPlanDigest] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState<"" | "preview" | "apply">("");
  const [checking, setChecking] = useState(false);
  const [searching, setSearching] = useState(false);
  const [problem, setProblem] = useState<{
    title?: string;
    error: unknown;
  } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  // A preview only stands for the backup it was made from. Reloading the list
  // can take the selected backup away.
  const outdated =
    loadedPreview !== null &&
    loadedPreview.mode !== "reverse" &&
    loadedPreview.snapshotId !== snapshot?.id;
  const preview = outdated ? null : loadedPreview;
  useEffect(() => {
    if (!outdated) return;
    clearPreview();
    setProblem({
      title: "The preview was removed",
      error:
        "Its backup is no longer the selected one. Check the backup above, then preview again.",
    });
  }, [outdated]);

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
  useEffect(() => {
    if (preview?.id) heading.current?.focus();
  }, [preview?.id]);

  function clearPreview() {
    setPreview(null);
    setVerifiedPlanDigest("");
    setConfirmation("");
    setProblem(null);
  }

  // Every change to the form. Only a restore with a known outcome goes with it.
  function startOver() {
    clearPreview();
    onRestore((current) => (unsettled(current) ? current : null));
  }

  async function readPreview(originalOperation?: string) {
    const reverse = originalOperation !== undefined;
    if (busy || (!reverse && (!snapshot?.tenantEligible || !company))) return;
    setBusy("preview");
    // The restore being undone stays, so its operation ID is not lost.
    if (reverse && originalOperation === restore?.operation?.id) clearPreview();
    else startOver();
    // A newer backup in a reloaded list must not take this one's place.
    if (!reverse) onSnapshot(snapshot);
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
              selection:
                mode === "selective"
                  ? records.map(({ family, id }) => ({ family, id }))
                  : [],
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
              setProblem({ error: failure });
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
      setProblem({ title: "No preview was made", error: failure });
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
  const earlierOpen = unsettled(restore);
  const canApply =
    applyAvailable && planVerified && Boolean(phrase) && !earlierOpen;

  async function apply(event: FormEvent) {
    event.preventDefault();
    if (!preview || !canApply || !phrase || confirmation !== phrase || busy)
      return;
    setBusy("apply");
    onApplying?.(true);
    onRestore(() => ({ preview, operation: null, error: null }));
    clearPreview();
    try {
      const reply = await request<OperationReply>({
        action: preview.mode === "reverse" ? "reverse" : "apply",
        environment,
        previewId: preview.id,
        confirmation,
      });
      settle(preview, { operation: operationFor(preview, reply), error: null });
    } catch (failure) {
      settle(preview, { error: failure });
    } finally {
      setBusy("");
      onApplying?.(false);
    }
  }

  // A late answer must not touch another restore, or one already settled.
  function settle({ id }: LoadedPreview, answer: Partial<Restore>) {
    onRestore((current) =>
      current?.preview.id === id && unsettled(current)
        ? { ...current, ...answer }
        : current,
    );
  }

  async function checkOutcome() {
    if (!restore || checking) return;
    const { preview } = restore;
    setChecking(true);
    try {
      const operation = operationFor(
        preview,
        await request<OperationReply>({
          action: "status",
          environment,
          previewId: preview.id,
        }),
      );
      settle(preview, {
        operation,
        error: operation
          ? null
          : "DZDistro has no record of this restore starting.",
      });
    } catch (failure) {
      settle(preview, { error: failure });
    } finally {
      setChecking(false);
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
          : searching
            ? "Wait for the search to finish."
            : "";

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
            startOver();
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
            startOver();
            onSnapshot(next);
          }}
        />
      </Step>
      <Step number={3} title="What should come back?">
        <ModeChoice
          mode={mode}
          disabled={busy !== ""}
          onChange={(next) => {
            startOver();
            setMode(next);
          }}
        />
        {mode === "selective" && (
          <RecordList
            environment={environment}
            company={company}
            snapshot={snapshot}
            canSearch={
              capability.version === 2 &&
              capability.previewEnabled &&
              capability.tenantSearchEnabled === true
            }
            onSearching={setSearching}
            available={capability.families}
            recreatable={
              capability.version === 2 ? capability.recreateFamilies : undefined
            }
            records={records}
            onChange={(next) => {
              startOver();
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
            startOver();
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
      {restore && (
        <RestoreOutcome
          environment={environment}
          restore={restore}
          applying={busy === "apply"}
          checking={checking}
          onCheck={() => void checkOutcome()}
          onDismiss={() => onRestore(() => null)}
          onReverse={
            capability?.reverseEnabled
              ? (operation) => void readPreview(operation)
              : undefined
          }
        />
      )}
      {(preview || problem) && (
        <Stack gap={4} borderTopWidth="1px" pt={6}>
          {preview && (
            <ResultHeading ref={heading} environment={environment}>
              {preview.mode === "reverse"
                ? "What undoing would change"
                : "What would come back"}
            </ResultHeading>
          )}
          {problem && <Problem {...problem} />}
          {preview && (
            <PreviewResult
              environment={environment}
              preview={preview}
              originalEnabled={capability?.originalEnabled}
              switchedOn={switchedOn === true}
              submitted={false}
              onVerified={setVerifiedPlanDigest}
            />
          )}
          {preview?.ready && switchedOn && !applyAvailable && (
            <Text color="fg.muted">
              This preview has expired. Preview it again.
            </Text>
          )}
          {applyAvailable && !planVerified && (
            <Text color="fg.muted">
              To go ahead, load the complete plan and check it first. The
              confirmation opens after that.
            </Text>
          )}
          {applyAvailable && planVerified && earlierOpen && (
            <Text color="fg.muted">
              The outcome of the restore above is still open. Check what
              happened to it, or dismiss it, before confirming this one.
            </Text>
          )}
          {preview && canApply && (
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
        </Stack>
      )}
      {advanced(tools)}
    </Stack>
  );
}
