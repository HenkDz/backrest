import {
  Alert,
  Box,
  Button,
  Code,
  Flex,
  Heading,
  Link,
  Stack,
  Text,
} from "@chakra-ui/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link as RouterLink } from "react-router";
import { DZDistroTenantRecovery } from "./DZDistroTenantRecovery";
import { RecoveryHealth } from "./RecoveryHealth";
import { Details, environmentColor, Problem } from "./RecoveryParts";
import { AnyBackup, WholeEnvironment } from "./RecoveryTools";
import { unsettled, type OnRestore, type Restore } from "./RestoreOutcome";
import {
  at,
  names,
  request,
  type BackupStatus,
  type Environment,
  type Snapshot,
  type Summary,
} from "./dzdistroBackupsClient";

function StagingRestoreLink() {
  return (
    <Stack gap={2} borderTopWidth="1px" pt={5}>
      <Heading as="h4" size="sm">
        Restore the whole staging database
      </Heading>
      <Text color="fg.muted" fontSize="sm">
        A separate step by step workflow, for staging only.
      </Text>
      <Link asChild colorPalette="blue" variant="underline" alignSelf="start">
        <RouterLink to="/database-restore">Guided staging restore</RouterLink>
      </Link>
    </Stack>
  );
}

function RecordedIds({ latest, restore }: BackupStatus) {
  const points = [
    ["Last backup", latest],
    [
      "Last passed restore test",
      restore?.state === "verified" ? restore : null,
    ],
  ] as const;
  if (points.every(([, point]) => !point)) return null;
  return (
    <Stack gap={2} borderTopWidth="1px" pt={5} fontSize="sm">
      <Heading as="h4" size="sm">
        Recorded backup IDs
      </Heading>
      {points.map(
        ([label, point]) =>
          point && (
            <Box key={label}>
              <Text color="fg.muted">
                {label}, {at(point.time)}
              </Text>
              <Code fontSize="xs" overflowWrap="anywhere" whiteSpace="normal">
                {point.snapshot}
              </Code>
            </Box>
          ),
      )}
    </Stack>
  );
}

function RecoveryWorkspace({
  environment,
  summary,
  query,
  onQuery,
  restore,
  onRestore,
  onApplying,
}: {
  environment: Environment;
  summary: Summary;
  query: string;
  onQuery: (query: string) => void;
  restore: Restore | null;
  onRestore: OnRestore;
  onApplying: (applying: boolean) => void;
}) {
  const { recoveryConfigured } = summary;
  const [all, setAll] = useState<Snapshot[]>([]);
  const [loading, setLoading] = useState(recoveryConfigured);
  const [error, setError] = useState<unknown>(null);
  const [chosen, setChosen] = useState<Snapshot>();
  const [tool, setTool] = useState<Snapshot>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!recoveryConfigured) return;
    const controller = new AbortController();
    setLoading(true);
    request<{ snapshots: Snapshot[] }>(
      { action: "snapshots", environment },
      controller.signal,
    )
      .then(({ snapshots }) => {
        setError(null);
        setAll(
          [...snapshots].sort(
            (left, right) => Date.parse(right.time) - Date.parse(left.time),
          ),
        );
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError(failure);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [environment, recoveryConfigured, attempt]);

  // Only backups DZDistro accepts are offered for previews. The others stay
  // reachable under Advanced.
  const usable = all.filter((item) => item.tenantEligible);
  // The list is the latest word on a backup: it may no longer be usable.
  const latest = (item?: Snapshot) =>
    item && (all.find(({ id }) => id === item.id) ?? item);
  const current = latest(chosen);
  const snapshot = current?.tenantEligible ? current : usable[0];
  const toolSnapshot = latest(tool) ?? snapshot ?? all[0];
  // A lookup by ID is newer than the list, so the list takes over its answer.
  const chooseTool = (next: Snapshot) => {
    const update = (item: Snapshot) => (item.id === next.id ? next : item);
    setTool(next);
    setAll((items) => items.map(update));
    setChosen((item) => item && update(item));
  };
  const tenantConfigured = summary.tenantConfigured.includes(environment);
  const status = summary.environments[environment];
  const reload = () => setAttempt((count) => count + 1);

  const advanced = (tools: ReactNode) => (
    <Box borderTopWidth="1px" pt={4}>
      <Details label="Advanced" large>
        <Stack gap={5} pt={4}>
          {recoveryConfigured ? (
            <>
              {error !== null && !tenantConfigured && (
                <Problem
                  title="The backups could not be loaded"
                  error={error}
                  onRetry={reload}
                  retrying={loading}
                />
              )}
              <AnyBackup
                environment={environment}
                all={all}
                value={toolSnapshot}
                onChange={chooseTool}
              />
              {toolSnapshot && (
                <WholeEnvironment
                  key={toolSnapshot.id}
                  environment={environment}
                  snapshot={toolSnapshot}
                />
              )}
            </>
          ) : (
            <Text color="fg.muted" fontSize="sm">
              The separate recovery host is not set up yet, so backups cannot be
              listed or rehearsed.
            </Text>
          )}
          {tools}
          <StagingRestoreLink />
          {status && <RecordedIds {...status} />}
        </Stack>
      </Details>
    </Box>
  );

  if (!tenantConfigured)
    return (
      <Stack gap={6}>
        <Text color="fg.muted">
          Restoring a single company is not set up for {names[environment]}. The
          tools for the whole environment are under Advanced.
        </Text>
        {advanced(null)}
      </Stack>
    );
  return (
    <DZDistroTenantRecovery
      environment={environment}
      backups={{
        usable,
        newerUnusable: Boolean(
          usable[0] && Date.parse(all[0].time) > Date.parse(usable[0].time),
        ),
        loading,
        error,
        reload,
      }}
      snapshot={snapshot}
      onSnapshot={setChosen}
      toolSnapshot={toolSnapshot}
      query={query}
      onQuery={onQuery}
      restore={restore}
      onRestore={onRestore}
      onApplying={onApplying}
      advanced={advanced}
    />
  );
}

export function DZDistroBackups() {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [checking, setChecking] = useState(false);
  const [environment, setEnvironment] = useState<Environment>("staging");
  // Kept when the environment changes, so a name is not typed twice.
  const [query, setQuery] = useState("");
  const [applying, setApplying] = useState(false);
  // Kept here so an open outcome is still there after a look at the other one.
  const [restores, setRestores] = useState<Record<Environment, Restore | null>>(
    { staging: null, production: null },
  );
  const updateRestore =
    (target: Environment): OnRestore =>
    (update) =>
      setRestores((all) => ({ ...all, [target]: update(all[target]) }));
  const poll = useRef(() => {});
  useEffect(() => {
    const controller = new AbortController();
    let inFlight = false;
    poll.current = async () => {
      if (inFlight) return;
      inFlight = true;
      setChecking(true);
      try {
        const value = await request<Summary>(undefined, controller.signal);
        setSummary(value);
        setError(null);
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure);
      } finally {
        inFlight = false;
        if (!controller.signal.aborted) setChecking(false);
      }
    };
    poll.current();
    const interval = window.setInterval(() => poll.current(), 30000);
    return () => {
      controller.abort();
      window.clearInterval(interval);
    };
  }, []);
  const color = environmentColor[environment];
  const other = environment === "staging" ? "production" : "staging";

  return (
    <Stack gap={5} maxW="60rem">
      <Flex columnGap={4} wrap="wrap" align="baseline" justify="space-between">
        <Heading as="h1" size="xl">
          Restore a company’s data
        </Heading>
        {summary?.readAt && error === null && (
          <Text fontSize="sm" color="fg.muted">
            Checked {at(summary.readAt)}, Algiers time
          </Text>
        )}
      </Flex>
      {error !== null && (
        <Problem
          title="Backup status could not be read"
          error={error}
          onRetry={() => poll.current()}
          retrying={checking}
        />
      )}
      {!summary && error === null && (
        <Text role="status" srOnly>
          Checking backup status…
        </Text>
      )}
      {(summary || error === null) && (
        // On a phone the company search comes first.
        <Box order={{ base: 1, md: 0 }}>
          <RecoveryHealth
            statuses={summary?.environments}
            unavailable={error !== null}
          />
        </Box>
      )}
      {summary && (
        <Box
          as="section"
          aria-label={`Restore in ${names[environment]}`}
          borderWidth="1px"
          borderColor={`${color}.muted`}
          borderRadius="lg"
          bg="bg.panel"
          overflow="hidden"
        >
          <Flex
            gap={3}
            px={{ base: 4, md: 6 }}
            py={3}
            align="center"
            justify="space-between"
            wrap="wrap"
            bg={`${color}.subtle`}
            borderBottomWidth="1px"
            borderColor={`${color}.muted`}
          >
            <Box>
              <Heading as="h2" size="lg" color={`${color}.fg`}>
                {names[environment]}
              </Heading>
              <Text fontSize="sm" color={`${color}.fg`}>
                {environment === "production"
                  ? "Live customer data"
                  : "Not live customer data"}
              </Text>
            </Box>
            <Button
              size="sm"
              variant="outline"
              bg="bg.panel"
              disabled={applying}
              onClick={() => {
                updateRestore(environment)((current) =>
                  unsettled(current) ? current : null,
                );
                setEnvironment(other);
              }}
            >
              Switch to {names[other]}
            </Button>
          </Flex>
          <Box p={{ base: 4, md: 6 }}>
            {unsettled(restores[other]) && (
              <Alert.Root status="warning" mb={6}>
                <Alert.Indicator />
                <Alert.Title>
                  The outcome of a restore in {names[other]} is still open.
                  Switch to {names[other]} to check it.
                </Alert.Title>
              </Alert.Root>
            )}
            <RecoveryWorkspace
              key={environment}
              environment={environment}
              summary={summary}
              query={query}
              onQuery={setQuery}
              restore={restores[environment]}
              onRestore={updateRestore(environment)}
              onApplying={setApplying}
            />
          </Box>
        </Box>
      )}
    </Stack>
  );
}
