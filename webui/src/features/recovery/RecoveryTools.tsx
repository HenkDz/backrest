import {
  Badge,
  Box,
  Button,
  Field,
  Flex,
  Heading,
  Input,
  NativeSelect,
  SimpleGrid,
  Stack,
  Text,
} from "@chakra-ui/react";
import { useState, type FormEvent } from "react";
import { Missing, Problem } from "./RecoveryParts";
import {
  at,
  request,
  snapshotId,
  type Environment,
  type Rehearsal,
  type Snapshot,
} from "./dzdistroBackupsClient";

// Any backup, including those that cannot be previewed.
export function AnyBackup({
  environment,
  all,
  value,
  onChange,
}: {
  environment: Environment;
  all: Snapshot[];
  value?: Snapshot;
  onChange: (snapshot: Snapshot) => void;
}) {
  const [lookup, setLookup] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const options =
    !value || all.some((item) => item.id === value.id) ? all : [value, ...all];

  async function find(event: FormEvent) {
    event.preventDefault();
    if (busy || !snapshotId.test(lookup)) return;
    setBusy(true);
    setError(null);
    try {
      const { snapshots } = await request<{ snapshots: Snapshot[] }>({
        action: "snapshots",
        environment,
        snapshotId: lookup,
      });
      if (snapshots.length === 1) onChange(snapshots[0]);
      else setError("No backup with this ID was found in this environment.");
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Stack gap={3}>
      <Heading as="h4" size="sm">
        Any backup
      </Heading>
      <Text color="fg.muted" fontSize="sm">
        The rehearsal and the original record below use this backup. It does not
        have to be ready for previews.
      </Text>
      {options.length > 0 && (
        <NativeSelect.Root>
          <NativeSelect.Field
            aria-label="Backup for these tools"
            value={value?.id}
            onChange={(event) => {
              const next = options.find(
                (item) => item.id === event.target.value,
              );
              if (next) onChange(next);
            }}
          >
            {options.map((item) => (
              <option key={item.id} value={item.id}>
                {at(item.time)} · {item.id.slice(0, 12)}
                {item.tenantEligible ? " · ready for previews" : ""}
              </option>
            ))}
          </NativeSelect.Field>
          <NativeSelect.Indicator />
        </NativeSelect.Root>
      )}
      <Box as="form" onSubmit={find}>
        <Flex gap={2} wrap="wrap" align="end">
          <Field.Root flex="1 1 14rem" w="auto">
            <Field.Label>Full backup ID</Field.Label>
            <Input
              autoComplete="off"
              value={lookup}
              onChange={(event) => setLookup(event.target.value.trim())}
            />
          </Field.Root>
          <Button
            type="submit"
            variant="outline"
            loading={busy}
            disabled={!snapshotId.test(lookup)}
          >
            Find backup
          </Button>
        </Flex>
      </Box>
      <Missing>
        {!lookup || snapshotId.test(lookup)
          ? ""
          : "A full backup ID is 64 characters of 0–9 and a–f."}
      </Missing>
      {error !== null && <Problem error={error} />}
    </Stack>
  );
}

export function WholeEnvironment({
  environment,
  snapshot,
}: {
  environment: Environment;
  snapshot: Snapshot;
}) {
  const [report, setReport] = useState<Rehearsal | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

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
    setError(null);
    setReport(null);
    try {
      const result = await request<{ rehearsal: Rehearsal }>({
        action: "rehearse",
        environment,
        snapshotId: snapshot.id,
      });
      setReport(result.rehearsal);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Stack gap={3} borderTopWidth="1px" pt={5}>
      <Heading as="h4" size="sm">
        Rehearse the whole environment
      </Heading>
      <Text color="fg.muted" fontSize="sm">
        The separate recovery host imports this backup into a disposable
        database and counts the core tables. Nothing live is touched. Uploaded
        files and traffic cutover need separate recovery steps.
      </Text>
      <Button
        alignSelf="start"
        variant="outline"
        onClick={() => void rehearse()}
        loading={busy}
        loadingText="Rehearsing…"
      >
        Run rehearsal
      </Button>
      {error !== null && <Problem error={error} />}
      {report && (
        <Box aria-live="polite">
          <Badge colorPalette="green">Import verified</Badge>
          <Text mt={2} fontSize="sm">
            {at(report.verifiedAt)} · {Math.round(report.durationMs / 1000)}{" "}
            seconds
          </Text>
          <SimpleGrid as="dl" mt={3} columns={{ base: 2, md: 4 }} gap={3}>
            {Object.entries(report.rowCounts).map(([table, count]) => (
              <Box key={table} fontSize="sm">
                <Text as="dt" color="fg.muted">
                  {table.replaceAll("_", " ")}
                </Text>
                <Box as="dd" fontWeight="medium">
                  {count}
                </Box>
              </Box>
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
    </Stack>
  );
}
