import {
  Badge,
  Box,
  Button,
  Code,
  Field,
  Flex,
  Heading,
  Input,
  Link,
  NativeSelect,
  SimpleGrid,
  Stack,
  Text,
} from "@chakra-ui/react";
import { useEffect, useState, type ReactNode } from "react";
import { Link as RouterLink } from "react-router";
import { DZDistroTenantRecovery } from "./DZDistroTenantRecovery";
import {
  at,
  environments,
  errorText,
  names,
  request,
  restoreLabels,
  snapshotId,
  type BackupStatus,
  type Environment,
  type Rehearsal,
  type Snapshot,
  type Summary,
} from "./dzdistroBackupsClient";

function Section({ children }: { children: ReactNode }) {
  return (
    <Stack
      gap={4}
      p={{ base: 4, md: 6 }}
      borderWidth="1px"
      borderRadius="lg"
      bg="bg.panel"
    >
      {children}
    </Stack>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Box>
      <Text as="dt" color="fg.muted" fontSize="sm">
        {label}
      </Text>
      <Box as="dd" fontWeight="medium">
        {children}
      </Box>
    </Box>
  );
}

function BackupCard({ name, status }: { name: string; status?: BackupStatus }) {
  const unavailable = !status || status.unavailable;
  return (
    <Section>
      <Heading size="md">{name}</Heading>
      <Stack as="dl" gap={3}>
        <Fact label="Last successful backup">
          {unavailable ? (
            "Unavailable"
          ) : status.latest ? (
            <>
              {at(status.latest.time)}
              <Text
                fontSize="xs"
                fontFamily="mono"
                color="fg.muted"
                title={status.latest.snapshot}
              >
                {status.latest.snapshot.slice(0, 12)}
              </Text>
            </>
          ) : (
            "No success recorded"
          )}
        </Fact>
        <Fact label="Next backup">
          {unavailable ? (
            "Unavailable"
          ) : status.next ? (
            <>
              {at(status.next.time)}
              {status.next.kind === "first" && " · Initial proof"}
            </>
          ) : (
            "No run scheduled"
          )}
        </Fact>
        <Fact label="Restore status">
          {unavailable ? (
            "Unavailable"
          ) : status.restore?.state === "verified" ? (
            <>
              <Badge colorPalette="green">Accepted proof</Badge>
              <Text fontSize="sm">{at(status.restore.time)}</Text>
              <Text
                fontSize="xs"
                fontFamily="mono"
                color="fg.muted"
                title={status.restore.snapshot}
              >
                {status.restore.snapshot.slice(0, 12)}
              </Text>
            </>
          ) : status.restore ? (
            restoreLabels[status.restore.state]
          ) : (
            "No accepted proof"
          )}
        </Fact>
      </Stack>
    </Section>
  );
}

function WholeEnvironment({
  environment,
  snapshot,
}: {
  environment: Environment;
  snapshot: Snapshot;
}) {
  const [report, setReport] = useState<Rehearsal | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function downloadHandoff(rehearsal: Rehearsal) {
    const handoff = {
      environment,
      rehearsal,
      coverage: "PostgreSQL archive import and core table counts",
      cutover: [
        "Restore the exact snapshot to the retained, isolated recovery target.",
        "Verify release compatibility, table counts, application readiness, queue and replay state, and required uploads.",
        "Record the new database and previous durable target. Obtain the owner's cutover authorization.",
        "Fence writers during the window, switch traffic, and verify readiness. Retain the previous target for rollback.",
      ],
    };
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(handoff, null, 2)], {
        type: "application/json",
      }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = `dzdistro-${environment}-${rehearsal.snapshotId.slice(0, 12)}-handoff.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function rehearse() {
    setBusy(true);
    setError("");
    setReport(null);
    try {
      const result = await request<{ rehearsal: Rehearsal }>({
        action: "rehearse",
        environment,
        snapshotId: snapshot.id,
      });
      setReport(result.rehearsal);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section>
      <Heading size="md">Whole-environment PostgreSQL rehearsal</Heading>
      <Text color="fg.muted">
        The separate recovery host imports this snapshot into a disposable
        database. The report covers PostgreSQL import and core table counts.
        Uploaded files and traffic cutover require separate recovery steps.
      </Text>
      <Button
        alignSelf="start"
        variant="outline"
        onClick={() => void rehearse()}
        loading={busy}
      >
        Run separate-host rehearsal
      </Button>
      {error && (
        <Text role="alert" color="fg.error">
          {error}
        </Text>
      )}
      {report && (
        <Box aria-live="polite">
          <Badge colorPalette="green">Import verified</Badge>
          <Text mt={2}>
            {at(report.verifiedAt)} · {Math.round(report.durationMs / 1000)}{" "}
            seconds
          </Text>
          <SimpleGrid as="dl" mt={3} columns={{ base: 2, md: 4 }} gap={3}>
            {Object.entries(report.rowCounts).map(([table, count]) => (
              <Fact label={table.replaceAll("_", " ")} key={table}>
                {count}
              </Fact>
            ))}
          </SimpleGrid>
          <Button
            mt={3}
            size="sm"
            variant="outline"
            onClick={() => downloadHandoff(report)}
          >
            Download cutover handoff
          </Button>
        </Box>
      )}
    </Section>
  );
}

function RecoveryWorkspace({
  environment,
  summary,
}: {
  environment: Environment;
  summary: Summary;
}) {
  const [snapshots, setSnapshots] = useState<Snapshot[]>([]);
  const [selected, setSelected] = useState<Snapshot>();
  const [lookup, setLookup] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  // Only backups DZDistro admitted for previews are offered when the panel
  // configuration lists them. Others stay reachable by full ID for rehearsal.
  const admittedOnly =
    summary.tenantAdmissionListed?.includes(environment) ?? false;
  const listed = admittedOnly
    ? snapshots.filter((item) => item.tenantEligible)
    : snapshots;

  async function load(id?: string) {
    setError("");
    setBusy(true);
    try {
      const result = await request<{ snapshots: Snapshot[] }>({
        action: "snapshots",
        environment,
        snapshotId: id,
      });
      if (id) {
        if (result.snapshots.length !== 1) {
          setError("The exact snapshot was not found in this environment.");
          return;
        }
        setSelected(result.snapshots[0]);
      } else {
        setSnapshots(result.snapshots);
        setLoaded(true);
        setSelected(
          (current) =>
            current &&
            (result.snapshots.find((item) => item.id === current.id) ??
              current),
        );
        if (!result.snapshots.length)
          setError("No snapshots were found in this environment.");
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Stack gap={4}>
      <Section>
        <Heading size="md">{names[environment]} recovery point</Heading>
        {summary.recoveryConfigured ? (
          <>
            <Flex gap={2} wrap="wrap" align="end">
              <Field.Root flex="1" minW="12rem">
                <Field.Label>Recent off-host snapshots</Field.Label>
                <NativeSelect.Root>
                  <NativeSelect.Field
                    value={selected?.id ?? ""}
                    onChange={(event) => {
                      setSelected(
                        listed.find((item) => item.id === event.target.value),
                      );
                    }}
                  >
                    <option value="">Select a snapshot</option>
                    {selected &&
                      !listed.some((item) => item.id === selected.id) && (
                        <option value={selected.id}>
                          {at(selected.time)} · {selected.id.slice(0, 12)}
                        </option>
                      )}
                    {listed.map((item) => (
                      <option key={item.id} value={item.id}>
                        {at(item.time)} · {item.id.slice(0, 12)}
                      </option>
                    ))}
                  </NativeSelect.Field>
                  <NativeSelect.Indicator />
                </NativeSelect.Root>
              </Field.Root>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => void load()}
              >
                Load recent backups
              </Button>
            </Flex>
            {admittedOnly && loaded && snapshots.length > 0 && (
              <Text fontSize="sm" color="fg.muted">
                {listed.length
                  ? `Showing the ${listed.length === 1 ? "backup" : `${listed.length} backups`} DZDistro has admitted for previews (${listed.length} of ${snapshots.length} recent backups).`
                  : `None of the ${snapshots.length} recent backups is admitted for previews yet.`}{" "}
                A preview runs against a candidate database that was built and
                checked from one backup, so DZDistro refuses previews of any
                other backup. To rehearse another backup, find it by full ID.
              </Text>
            )}
            <Flex gap={2} wrap="wrap" align="end">
              <Field.Root minW="12rem" flex="1">
                <Field.Label>Find a snapshot by full ID</Field.Label>
                <Input
                  value={lookup}
                  onChange={(event) => setLookup(event.target.value.trim())}
                />
              </Field.Root>
              <Button
                variant="outline"
                disabled={busy || !snapshotId.test(lookup)}
                onClick={() => void load(lookup)}
              >
                Find snapshot
              </Button>
            </Flex>
          </>
        ) : (
          <Text color="fg.muted">
            The separate recovery host is awaiting configuration.
          </Text>
        )}
        {selected && (
          <Text fontSize="sm">
            Selected snapshot <Code overflowWrap="anywhere">{selected.id}</Code>
          </Text>
        )}
        {busy && <Text role="status">Reading the off-host repository…</Text>}
        {error && (
          <Text role="alert" color="fg.error">
            {error}
          </Text>
        )}
      </Section>
      {selected && (
        <WholeEnvironment
          key={`rehearsal-${selected.id}`}
          environment={environment}
          snapshot={selected}
        />
      )}
      {summary.tenantConfigured.includes(environment) && (
        <DZDistroTenantRecovery
          key={`tenant-${selected?.id ?? "status"}`}
          environment={environment}
          snapshot={selected}
        />
      )}
    </Stack>
  );
}

export function DZDistroBackups() {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [error, setError] = useState("");
  const [environment, setEnvironment] = useState<Environment>("staging");
  useEffect(() => {
    const controller = new AbortController();
    let inFlight = false;
    async function poll() {
      if (inFlight) return;
      inFlight = true;
      try {
        const value = await request<Summary>(undefined, controller.signal);
        setSummary(value);
        setError("");
      } catch (failure) {
        if (!controller.signal.aborted) {
          setError(errorText(failure));
        }
      } finally {
        inFlight = false;
      }
    }
    void poll();
    const interval = window.setInterval(poll, 30000);
    return () => {
      controller.abort();
      window.clearInterval(interval);
    };
  }, []);

  return (
    <Stack gap={4} maxW="76rem">
      <Flex gap={2} wrap="wrap" align="center" justify="space-between">
        <Heading size="lg">DZDistro backups</Heading>
        <Link asChild colorPalette="blue">
          <RouterLink to="/database-restore">Guided staging restore</RouterLink>
        </Link>
      </Flex>
      {summary?.readAt && !error && (
        <Text fontSize="sm" color="fg.muted">
          Checked {at(summary.readAt)} · Africa/Algiers
        </Text>
      )}
      {error && (
        <Text role="alert" color="fg.error">
          {error}
        </Text>
      )}
      {!summary && !error && <Text role="status">Checking backup status…</Text>}
      <SimpleGrid columns={{ base: 1, md: 2 }} gap={4}>
        {environments.map((item) => (
          <BackupCard
            key={item}
            name={names[item]}
            status={error ? undefined : summary?.environments[item]}
          />
        ))}
      </SimpleGrid>
      {summary && (
        <>
          <Flex gap={2} role="group" aria-label="Recovery environment">
            {environments.map((item) => (
              <Button
                key={item}
                aria-pressed={item === environment}
                variant={item === environment ? "solid" : "outline"}
                onClick={() => setEnvironment(item)}
              >
                {names[item]}
              </Button>
            ))}
          </Flex>
          <RecoveryWorkspace
            key={environment}
            environment={environment}
            summary={summary}
          />
        </>
      )}
    </Stack>
  );
}
