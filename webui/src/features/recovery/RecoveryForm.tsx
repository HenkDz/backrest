import {
  Alert,
  Box,
  Button,
  Code,
  Field,
  Flex,
  Heading,
  IconButton,
  Input,
  NativeSelect,
  RadioCard,
  SimpleGrid,
  Skeleton,
  Stack,
  Text,
} from "@chakra-ui/react";
import { useState, type FormEvent, type ReactNode } from "react";
import { FiRefreshCw, FiX } from "react-icons/fi";
import { Details, Missing, Problem } from "./RecoveryParts";
import { RecordSearch } from "./RecordSearch";
import {
  ago,
  atShort,
  families,
  names,
  recordNames,
  validId,
  type Company,
  type Environment,
  type Family,
  type PickedRecord,
  type Snapshot,
} from "./dzdistroBackupsClient";

const either = new Intl.ListFormat("en-GB", { type: "disjunction" });

export type Backups = {
  // Only backups that DZDistro accepts for previews, newest first.
  usable: Snapshot[];
  newerUnusable: boolean;
  loading: boolean;
  error: unknown;
  reload: () => void;
};

export function Step({
  number,
  title,
  children,
}: {
  number: number;
  title: string;
  children: ReactNode;
}) {
  return (
    <Stack as="section" aria-label={title} gap={3} minW={0}>
      <Heading as="h3" size="sm">
        {number}. {title}
      </Heading>
      {children}
    </Stack>
  );
}

export function BackupStep({
  environment,
  backups: { usable, newerUnusable, loading, error, reload },
  snapshot,
  onChange,
}: {
  environment: Environment;
  backups: Backups;
  snapshot?: Snapshot;
  onChange: (snapshot?: Snapshot) => void;
}) {
  if (error !== null)
    return (
      <Problem
        title="The backups could not be loaded"
        error={error}
        onRetry={reload}
        retrying={loading}
      />
    );
  if (loading && !snapshot)
    return (
      <Stack gap={2}>
        <Skeleton h="10" aria-hidden />
        <Text role="status" color="fg.muted" fontSize="sm">
          Loading the {names[environment].toLowerCase()} backups…
        </Text>
      </Stack>
    );
  if (!snapshot)
    return (
      <Alert.Root status="warning">
        <Alert.Indicator />
        <Alert.Content gap={2}>
          <Alert.Title>No backup is ready for previews</Alert.Title>
          <Alert.Description>
            DZDistro must admit a {names[environment].toLowerCase()} backup
            before a company can be restored from it. Other backups can still be
            rehearsed under Advanced.
          </Alert.Description>
          <Button
            size="sm"
            variant="outline"
            alignSelf="start"
            onClick={reload}
          >
            <FiRefreshCw /> Check again
          </Button>
        </Alert.Content>
      </Alert.Root>
    );
  const options = usable.some((item) => item.id === snapshot.id)
    ? usable
    : [snapshot, ...usable];
  return (
    <Stack gap={1.5}>
      <Flex gap={2}>
        <NativeSelect.Root flex="1">
          <NativeSelect.Field
            aria-label="Backup to restore from"
            value={snapshot.id}
            onChange={(event) =>
              onChange(options.find((item) => item.id === event.target.value))
            }
          >
            {options.map((item) => (
              <option key={item.id} value={item.id}>
                {atShort(item.time)} · {ago(item.time)}
              </option>
            ))}
          </NativeSelect.Field>
          <NativeSelect.Indicator />
        </NativeSelect.Root>
        <IconButton
          aria-label="Check for newer backups"
          title="Check for newer backups"
          variant="outline"
          loading={loading}
          onClick={reload}
        >
          <FiRefreshCw />
        </IconButton>
      </Flex>
      {newerUnusable && (
        <Text color="fg.muted" fontSize="sm">
          Newer backups exist, but DZDistro has not admitted them for previews.
        </Text>
      )}
      <Details label="Show backup ID">
        <Code overflowWrap="anywhere" whiteSpace="normal" fontSize="xs">
          {snapshot.id}
        </Code>
      </Details>
    </Stack>
  );
}

const modes = [
  ["selective", "Selected records", "Bring back only the records you list."],
  [
    "rollback",
    "Everything for this company",
    "Take the company back to this backup. Work done since then is replaced.",
  ],
] as const;
export type Mode = (typeof modes)[number][0];

export function ModeChoice({
  mode,
  disabled,
  onChange,
}: {
  mode: Mode;
  disabled: boolean;
  onChange: (mode: Mode) => void;
}) {
  return (
    <RadioCard.Root
      aria-label="What should come back?"
      size="sm"
      value={mode}
      disabled={disabled}
      onValueChange={({ value }) =>
        onChange(value === "rollback" ? "rollback" : "selective")
      }
    >
      <SimpleGrid columns={{ base: 1, md: 2 }} gap={3}>
        {modes.map(([value, title, text]) => (
          <RadioCard.Item key={value} value={value}>
            <RadioCard.ItemHiddenInput />
            <RadioCard.ItemControl>
              <RadioCard.ItemContent>
                <RadioCard.ItemText>{title}</RadioCard.ItemText>
                <RadioCard.ItemDescription>{text}</RadioCard.ItemDescription>
              </RadioCard.ItemContent>
              <RadioCard.ItemIndicator />
            </RadioCard.ItemControl>
          </RadioCard.Item>
        ))}
      </SimpleGrid>
    </RadioCard.Root>
  );
}

export function RecordList({
  environment,
  company,
  snapshot,
  canSearch,
  onSearching,
  available,
  recreatable,
  records,
  onChange,
}: {
  environment: Environment;
  company?: Company;
  snapshot?: Snapshot;
  canSearch: boolean;
  onSearching: (searching: boolean) => void;
  available: Family[];
  recreatable?: Family[];
  records: PickedRecord[];
  onChange: (records: PickedRecord[]) => void;
}) {
  // Capabilities cannot announce record search, so the first search finds out.
  const [unavailable, setUnavailable] = useState(false);
  const searchable = canSearch && !unavailable;
  const [family, setFamily] = useState<Family>(available[0] ?? "orders");
  const [recordId, setRecordId] = useState("");
  const typed = recordId.trim();
  const problem = !available.includes(family)
    ? "The recovery bridge does not offer this type of record."
    : !typed
      ? ""
      : !validId(typed)
        ? "A record ID is a whole number, such as 1042. It is not the number printed on the document."
        : records.length >= 100
          ? "A preview takes at most 100 records."
          : records.some(
                (record) => record.family === family && record.id === typed,
              )
            ? "This record is already in the list."
            : "";

  function add(event: FormEvent) {
    event.preventDefault();
    if (!typed || problem) return;
    onChange([...records, { family, id: typed }]);
    setRecordId("");
  }

  const typeField = (
    <Field.Root flex="1 1 11rem" w="auto">
      <Field.Label>Type of record</Field.Label>
      <NativeSelect.Root>
        <NativeSelect.Field
          value={family}
          onChange={(event) => setFamily(event.target.value as Family)}
        >
          {available.map((item) => (
            <option key={item} value={item}>
              {families[item]}
            </option>
          ))}
        </NativeSelect.Field>
        <NativeSelect.Indicator />
      </NativeSelect.Root>
    </Field.Root>
  );
  const byId = (
    <>
      <Box as="form" onSubmit={add}>
        <Flex gap={2} align="end" flexWrap="wrap">
          {!searchable && typeField}
          <Field.Root flex="1 1 8rem" w="auto" invalid={problem !== ""}>
            <Field.Label>Record ID in DZDistro</Field.Label>
            <Input
              inputMode="numeric"
              autoComplete="off"
              value={recordId}
              onChange={(event) => setRecordId(event.target.value)}
            />
          </Field.Root>
          <Button
            type="submit"
            variant="outline"
            disabled={!typed || problem !== ""}
          >
            Add record
          </Button>
        </Flex>
      </Box>
      <Missing>{problem}</Missing>
    </>
  );

  return (
    <Stack gap={3}>
      {searchable ? (
        <>
          <RecordSearch
            environment={environment}
            company={company}
            snapshot={snapshot}
            family={family}
            typeField={typeField}
            records={records}
            onChange={onChange}
            onSearching={onSearching}
            onUnavailable={() => setUnavailable(true)}
          />
          <Details label="Know the record ID?">
            <Stack gap={2} pt={2}>
              <Text color="fg.muted" fontSize="sm">
                This uses the type of record chosen above.
              </Text>
              {byId}
            </Stack>
          </Details>
        </>
      ) : (
        <>
          {unavailable && (
            <Text role="status" color="fg.muted" fontSize="sm">
              DZDistro {names[environment].toLowerCase()} does not offer record
              search yet, so enter the record’s ID.
            </Text>
          )}
          {byId}
        </>
      )}
      {records.length > 0 && (
        <Flex
          as="ul"
          gap={2}
          wrap="wrap"
          listStyleType="none"
          aria-label="Records to restore"
        >
          {records.map((record, index) => (
            <li key={`${record.family}-${record.id}`}>
              <Button
                size="sm"
                variant="subtle"
                aria-label={`Remove ${record.label ?? `${recordNames[record.family]} ${record.id}`}`}
                onClick={() => onChange(records.filter((_, i) => i !== index))}
              >
                {record.label ?? `${recordNames[record.family]} #${record.id}`}{" "}
                <FiX />
              </Button>
            </li>
          ))}
        </Flex>
      )}
      {!!recreatable?.length && (
        <Text color="fg.muted" fontSize="sm">
          Missing{" "}
          {either.format(
            recreatable.map((item) => families[item].toLowerCase()),
          )}{" "}
          may come back as new records linked to the originals.
        </Text>
      )}
    </Stack>
  );
}
