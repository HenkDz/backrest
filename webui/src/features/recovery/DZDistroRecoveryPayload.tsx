import {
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
  Text,
} from "@chakra-ui/react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  errorText,
  families,
  numericId,
  recordNames,
  refusal,
  type Company,
  type Environment,
  type Family,
  type Preview,
  type RecoveryEffect,
  type Snapshot,
} from "./dzdistroBackupsClient";
import { readOriginal, readPlan } from "./dzdistroPayloadClient";

const economicFamilies = [
  "orders",
  "invoices",
  "payments",
  "stock_movements",
] as const;

function effectLabel(effect: RecoveryEffect, refusalCodes?: string[]) {
  if (refusalCodes?.length) return "Blocked";
  switch (effect) {
    case "recreate":
      return "Comes back as a new record";
    case "recover":
      return "Comes back";
    case "compensate":
      return "Corrected";
    case "supersede":
      return "Replaced";
    case "preserve":
      return "Stays as it is";
  }
}

function JsonContents({ value }: { value: unknown }) {
  return (
    <Box
      as="pre"
      bg="bg.subtle"
      borderWidth="1px"
      rounded="md"
      p={3}
      fontSize="sm"
      maxH="24rem"
      overflow="auto"
      whiteSpace="pre-wrap"
      overflowWrap="anywhere"
      tabIndex={0}
    >
      {JSON.stringify(value, null, 2)}
    </Box>
  );
}

export function OriginalRecordReader({
  environment,
  snapshot,
  company,
}: {
  environment: Environment;
  snapshot: Snapshot;
  company?: Company;
}) {
  const [tenantId, setTenantId] = useState(company?.tenantId ?? "");
  const [family, setFamily] = useState<Family>("invoices");
  const [id, setId] = useState("");
  const [original, setOriginal] = useState<Awaited<
    ReturnType<typeof readOriginal>
  > | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const read = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      read.current?.abort();
      read.current = null;
    },
    [],
  );

  function clear() {
    setOriginal(null);
    setError("");
  }

  async function load(event: FormEvent) {
    event.preventDefault();
    if (loading || !numericId.test(tenantId) || !numericId.test(id)) return;
    clear();
    const controller = new AbortController();
    read.current = controller;
    setLoading(true);
    try {
      const result = await readOriginal(
        environment,
        { tenantId, snapshotId: snapshot.id, record: { family, id } },
        controller.signal,
      );
      if (!controller.signal.aborted) setOriginal(result);
    } catch (failure) {
      if (!controller.signal.aborted) setError(errorText(failure));
    } finally {
      if (read.current === controller) {
        read.current = null;
        setLoading(false);
      }
    }
  }

  function download() {
    if (!original) return;
    const url = URL.createObjectURL(
      new Blob([original.bytes], { type: "application/json" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = `dzdistro-${environment}-tenant-${tenantId}-${family}-${id}-${snapshot.id.slice(0, 12)}.json`;
    link.click();
    const revoke = URL.revokeObjectURL.bind(URL);
    window.setTimeout(() => revoke(url), 1000);
  }

  return (
    <Stack gap={3} borderTopWidth="1px" pt={5}>
      <Heading as="h4" size="sm">
        Original record from this backup
      </Heading>
      <Text color="fg.muted" fontSize="sm">
        View or export one business record exactly as it was. Exports are for
        authorized operators to deliver to the company.
      </Text>
      <Box as="form" onSubmit={load}>
        <chakra.fieldset disabled={loading} display="grid" gap={3}>
          <SimpleGrid columns={{ base: 1, md: 3 }} gap={3}>
            <Field.Root>
              <Field.Label>Original company ID</Field.Label>
              <Input
                value={tenantId}
                inputMode="numeric"
                onChange={(event) => {
                  setTenantId(event.target.value);
                  clear();
                }}
              />
            </Field.Root>
            <Field.Root>
              <Field.Label>Original type of record</Field.Label>
              <NativeSelect.Root>
                <NativeSelect.Field
                  value={family}
                  onChange={(event) => {
                    setFamily(event.target.value as Family);
                    clear();
                  }}
                >
                  {economicFamilies.map((item) => (
                    <option key={item} value={item}>
                      {families[item]}
                    </option>
                  ))}
                </NativeSelect.Field>
                <NativeSelect.Indicator />
              </NativeSelect.Root>
            </Field.Root>
            <Field.Root>
              <Field.Label>Original record ID</Field.Label>
              <Input
                value={id}
                inputMode="numeric"
                onChange={(event) => {
                  setId(event.target.value);
                  clear();
                }}
              />
            </Field.Root>
          </SimpleGrid>
          <Button
            type="submit"
            variant="outline"
            justifySelf="start"
            disabled={!numericId.test(tenantId) || !numericId.test(id)}
          >
            View original
          </Button>
          {(!numericId.test(tenantId) || !numericId.test(id)) && (
            <Text role="status" color="fg.muted" fontSize="sm">
              Enter the company ID and the record ID, both whole numbers, to
              view the original.
            </Text>
          )}
        </chakra.fieldset>
      </Box>
      {loading && (
        <Flex gap={2} align="center">
          <Text role="status">Reading and verifying the original…</Text>
          <Button
            size="sm"
            variant="plain"
            onClick={() => read.current?.abort()}
          >
            Cancel read
          </Button>
        </Flex>
      )}
      {error && (
        <Text role="alert" color="fg.error">
          {error}
        </Text>
      )}
      {original && (
        <Stack gap={3} aria-live="polite">
          <Text fontSize="sm" overflowWrap="anywhere">
            Verified SHA-256{" "}
            <Code overflowWrap="anywhere" whiteSpace="normal">
              {original.digest}
            </Code>
          </Text>
          <JsonContents value={original.businessContents} />
          <Button variant="outline" alignSelf="start" onClick={download}>
            Export original JSON
          </Button>
        </Stack>
      )}
    </Stack>
  );
}

export function RecoveryPlanReader({
  environment,
  preview,
  onVerified,
}: {
  environment: Environment;
  preview: Preview;
  onVerified: (digest: string) => void;
}) {
  const [plan, setPlan] = useState<Awaited<ReturnType<typeof readPlan>> | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const read = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      read.current?.abort();
      read.current = null;
    },
    [],
  );

  const detailed =
    plan?.records.filter(
      (record) => record.posting || record.refusalCodes.length,
    ) ?? [];
  const plain = (plan?.records.length ?? 0) - detailed.length;

  async function load() {
    if (loading || plan) return;
    const controller = new AbortController();
    read.current = controller;
    setLoading(true);
    setError("");
    try {
      const result = await readPlan(environment, preview, controller.signal);
      if (!controller.signal.aborted) {
        setPlan(result);
        onVerified(result.digest);
      }
    } catch (failure) {
      if (!controller.signal.aborted) setError(errorText(failure));
    } finally {
      if (read.current === controller) {
        read.current = null;
        setLoading(false);
      }
    }
  }

  return (
    <Stack gap={3}>
      {!plan && (
        <Flex align="center" gap={2} wrap="wrap">
          <Button
            variant="outline"
            loading={loading}
            onClick={() => void load()}
          >
            Load complete plan
          </Button>
          {loading && (
            <Button variant="plain" onClick={() => read.current?.abort()}>
              Cancel plan read
            </Button>
          )}
        </Flex>
      )}
      {error && (
        <Text role="alert" color="fg.error">
          {error}
        </Text>
      )}
      {plan && (
        <Stack gap={4}>
          <Text fontSize="sm" overflowWrap="anywhere">
            Verified plan SHA-256{" "}
            <Code overflowWrap="anywhere" whiteSpace="normal">
              {plan.digest}
            </Code>
          </Text>
          {detailed.map((record, index) => (
            <Stack
              key={`${record.family}-${record.id}-${index}`}
              borderWidth="1px"
              rounded="md"
              p={3}
              gap={3}
            >
              <Heading size="sm">
                {recordNames[record.family]} #{record.id} ·{" "}
                {effectLabel(record.effect, record.refusalCodes)}
              </Heading>
              {record.refusalCodes.map((code) => (
                <Text key={code} color="fg.error">
                  {refusal(code)}
                </Text>
              ))}
              {record.posting && (
                <SimpleGrid columns={{ base: 1, md: 2 }} gap={3}>
                  <Stack minW={0}>
                    <Text fontWeight="medium">Original posting</Text>
                    {record.posting.original ? (
                      <JsonContents value={record.posting.original} />
                    ) : (
                      <Text color="fg.muted">None</Text>
                    )}
                  </Stack>
                  <Stack minW={0}>
                    <Text fontWeight="medium">Proposed replacement</Text>
                    {record.effect === "recreate" && (
                      <Text color="fg.muted" fontSize="sm">
                        Number or reference assigned on apply.
                      </Text>
                    )}
                    {record.posting.replacement ? (
                      <JsonContents value={record.posting.replacement} />
                    ) : (
                      <Text color="fg.muted">None</Text>
                    )}
                  </Stack>
                </SimpleGrid>
              )}
              {!!record.posting?.projectedEffects?.length && (
                <Stack>
                  <Text fontWeight="medium">Projected effects</Text>
                  <JsonContents value={record.posting.projectedEffects} />
                </Stack>
              )}
            </Stack>
          ))}
          {plain > 0 && (
            <Text color="fg.muted" fontSize="sm">
              {detailed.length > 0
                ? "The other records listed above have no posting to compare."
                : "The plan matches the list above. None of these records has a posting to compare."}
            </Text>
          )}
        </Stack>
      )}
    </Stack>
  );
}
