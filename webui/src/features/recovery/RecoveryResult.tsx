import {
  Alert,
  Box,
  Button,
  chakra,
  Code,
  Flex,
  Heading,
  Stack,
  Text,
} from "@chakra-ui/react";
import { useState, type Ref } from "react";
import { RecoveryPlanReader } from "./DZDistroRecoveryPayload";
import { companyLabel } from "./DZDistroTenantFinder";
import { Details, EnvironmentBadge } from "./RecoveryParts";
import {
  at,
  names,
  recordNames,
  refusal,
  type Capabilities,
  type Company,
  type Environment,
  type Operation,
  type Preview,
  type RecoveryEffect,
} from "./dzdistroBackupsClient";

export type LoadedPreview = Preview & {
  bridgeVersion: Capabilities["version"];
  confirmationPhrase: string | null;
  company: Company;
  // Unknown when an earlier restore is being undone.
  backupTime?: string;
};

type Change = Preview["changes"][number];
const recordLabel = ({ family, id }: Pick<Change, "family" | "id">) =>
  `${recordNames[family]} #${id}`;

// What each effect means for the customer. What gets replaced is said first.
const effectGroups: [RecoveryEffect, string, string][] = [
  [
    "supersede",
    "Replaced",
    "Today’s version gives way to the one in the backup.",
  ],
  ["recover", "Comes back", "Restored as it was in the backup."],
  [
    "recreate",
    "Comes back as a new record",
    "Posted again with a new number, linked to the original.",
  ],
  ["compensate", "Corrected", "A balancing entry is added."],
  ["preserve", "Stays as it is", "Checked, and not changed."],
];

const firstShown = 12;

function Records({ changes }: { changes: Change[] }) {
  const [all, setAll] = useState(false);
  const visible = all ? changes : changes.slice(0, firstShown);
  return (
    <Flex
      as="ul"
      wrap="wrap"
      columnGap={4}
      rowGap={1}
      fontSize="sm"
      listStyleType="none"
      align="center"
    >
      {visible.map((change) => (
        <li key={`${change.family}-${change.id}`}>{recordLabel(change)}</li>
      ))}
      {changes.length > firstShown && (
        <li>
          <Button size="xs" variant="outline" onClick={() => setAll(!all)}>
            {all ? "Show fewer" : `Show all ${changes.length}`}
          </Button>
        </li>
      )}
    </Flex>
  );
}

function ChangeSummary({ preview }: { preview: LoadedPreview }) {
  const refused = preview.changes.filter(
    (change) => change.refusalCodes?.length,
  );
  const allowed = preview.changes.filter(
    (change) => !change.refusalCodes?.length,
  );
  return (
    <Stack gap={0} borderWidth="1px" borderRadius="md">
      {refused.length > 0 && (
        <Box px={4} py={3}>
          <Text fontWeight="semibold" color="fg.warning">
            Blocked · {refused.length}
          </Text>
          <Stack as="ul" gap={2} mt={1} listStyleType="none">
            {refused.map((change) => (
              <chakra.li key={`${change.family}-${change.id}`} fontSize="sm">
                <Text fontWeight="medium">{recordLabel(change)}</Text>
                {change.refusalCodes?.map((code) => (
                  <Text key={code} color="fg.muted">
                    {refusal(code)}
                  </Text>
                ))}
              </chakra.li>
            ))}
          </Stack>
        </Box>
      )}
      {!preview.ready && allowed.length > 0 && (
        <Text
          px={4}
          py={3}
          fontSize="sm"
          color="fg.muted"
          borderTopWidth={refused.length ? "1px" : undefined}
        >
          Held back until the block is resolved:
        </Text>
      )}
      {effectGroups.map(([effect, title, meaning]) => {
        const changes = allowed.filter((change) => change.effect === effect);
        return changes.length ? (
          <Box key={effect} px={4} py={3} _notFirst={{ borderTopWidth: "1px" }}>
            <Text fontWeight="semibold">
              {title} · {changes.length}
            </Text>
            <Text color="fg.muted" fontSize="sm" mb={1}>
              {meaning}
            </Text>
            <Records changes={changes} />
          </Box>
        ) : null;
      })}
    </Stack>
  );
}

const previewTitles = {
  selective: "Selected records",
  rollback: "Everything",
  reverse: "Undoing an earlier restore",
};

export function PreviewResult({
  environment,
  preview,
  originalEnabled,
  switchedOn,
  submitted,
  onVerified,
}: {
  environment: Environment;
  preview: LoadedPreview;
  originalEnabled?: boolean;
  switchedOn: boolean;
  // Once confirmed, the preview no longer says what is true now.
  submitted: boolean;
  onVerified: (digest: string) => void;
}) {
  const explained = preview.changes.flatMap(
    (change) => change.refusalCodes ?? [],
  );
  const codes = [...new Set([...preview.blockers, ...explained])];
  // A reason already given beside a record is not repeated on its own.
  const general = preview.blockers.filter((code) => !explained.includes(code));
  const advice = [
    explained.length > 0 &&
      "Nothing is restored while any record is blocked. See the reasons below.",
    originalEnabled &&
      "You can still view and export the originals under Advanced.",
  ].filter(Boolean);
  return (
    <Stack gap={4}>
      <Text>
        {previewTitles[preview.mode]} for{" "}
        <chakra.span fontWeight="semibold">
          {companyLabel(preview.company)}
        </chakra.span>
        {preview.backupTime && `, from the backup of ${at(preview.backupTime)}`}
        .{!submitted && " Nothing has been changed."}
      </Text>
      {!submitted && (
        <Alert.Root
          status={!preview.ready ? "warning" : switchedOn ? "success" : "info"}
        >
          <Alert.Indicator />
          <Alert.Content gap={1}>
            <Alert.Title>
              {preview.ready
                ? switchedOn
                  ? `Ready: this ${preview.mode === "reverse" ? "restore can be undone" : "can be restored"}`
                  : `For review only: ${preview.mode === "reverse" ? "undoing a restore" : "restoring"} is switched off for ${names[environment]}`
                : `Blocked: this ${preview.mode === "reverse" ? "restore can’t be undone" : "can’t be restored"}`}
            </Alert.Title>
            {preview.ready ? (
              <Alert.Description>
                Every change is listed below. This preview expires{" "}
                {at(preview.expiresAt)}.
              </Alert.Description>
            ) : (
              <>
                {general.map((code) => (
                  <Alert.Description key={code}>
                    {refusal(code)}
                  </Alert.Description>
                ))}
                {advice.length > 0 && (
                  <Alert.Description>{advice.join(" ")}</Alert.Description>
                )}
              </>
            )}
          </Alert.Content>
        </Alert.Root>
      )}
      {preview.changes.length > 0 && <ChangeSummary preview={preview} />}
      {preview.bridgeVersion === 2 && preview.planDigest && (
        <RecoveryPlanReader
          key={preview.id}
          environment={environment}
          preview={preview}
          onVerified={onVerified}
        />
      )}
      <Details label="Technical details">
        <Stack as="dl" gap={1} pt={2} fontSize="sm">
          {[
            ["Preview ID", preview.id],
            ["Backup ID", preview.snapshotId],
            ["Company ID", preview.tenantId],
            ...(codes.length ? [["Reason codes", codes.join(", ")]] : []),
          ].map(([label, value]) => (
            <Flex
              key={label}
              columnGap={2}
              wrap={{ base: "wrap", md: "nowrap" }}
            >
              <Text as="dt" color="fg.muted" minW="7rem">
                {label}
              </Text>
              <Box as="dd" minW={0}>
                <Code overflowWrap="anywhere" whiteSpace="normal">
                  {value}
                </Code>
              </Box>
            </Flex>
          ))}
        </Stack>
      </Details>
    </Stack>
  );
}

const operationText: Record<
  Operation["state"],
  {
    status: "success" | "info" | "error" | "warning";
    title: string;
    text: string;
  }
> = {
  applied: {
    status: "success",
    title: "Restored",
    text: "The changes in the preview were made.",
  },
  reversed: {
    status: "success",
    title: "Undone",
    text: "The earlier restore was reversed.",
  },
  running: {
    status: "info",
    title: "Still running",
    text: "DZDistro is making the changes. Check again in a moment.",
  },
  failed: {
    status: "error",
    title: "Not completed",
    text: "DZDistro reported that this did not complete.",
  },
  held: {
    status: "warning",
    title: "On hold",
    text: "An operator must check what was changed before anything else is restored for this company.",
  },
};

export function OperationResult({
  environment,
  operation,
  company,
  onReverse,
}: {
  environment: Environment;
  operation: Operation;
  company?: Company;
  onReverse?: () => void;
}) {
  const { status, title, text } = operationText[operation.state];
  const name = companyLabel(company ?? { tenantId: operation.tenantId });
  return (
    <Stack gap={3}>
      <Alert.Root status={status} role="status">
        <Alert.Indicator />
        <Alert.Content gap={1}>
          <Alert.Title>
            {title} · {name} · {names[environment]}
          </Alert.Title>
          <Alert.Description>{text}</Alert.Description>
          {operation.code && (
            <Alert.Description>{refusal(operation.code)}</Alert.Description>
          )}
        </Alert.Content>
      </Alert.Root>
      {!!operation.replacements?.length && (
        <Box borderWidth="1px" borderRadius="md" px={4} py={3}>
          <Text fontWeight="semibold" mb={1}>
            New records
          </Text>
          <Stack as="ul" gap={1} fontSize="sm" listStyleType="none">
            {operation.replacements.map((item) => (
              <li key={`${item.family}-${item.id}`}>
                {recordLabel(item)} is now{" "}
                <chakra.span fontWeight="medium">
                  {item.replacementNumber ?? item.replacementId}
                </chakra.span>
                {item.replacementNumber !== null && (
                  <chakra.span color="fg.muted">
                    {" "}
                    (record ID {item.replacementId})
                  </chakra.span>
                )}
              </li>
            ))}
          </Stack>
        </Box>
      )}
      <Text fontSize="sm" color="fg.muted">
        Operation ID, to keep for your records:{" "}
        <Code overflowWrap="anywhere" whiteSpace="normal">
          {operation.id}
        </Code>
        {operation.code && (
          <>
            {" "}
            Code: <Code>{operation.code}</Code>
          </>
        )}
      </Text>
      {onReverse && (
        <Button
          size="sm"
          variant="outline"
          alignSelf="start"
          onClick={onReverse}
        >
          Preview undoing this restore
        </Button>
      )}
    </Stack>
  );
}

export function ResultHeading({
  environment,
  children,
  ref,
}: {
  environment: Environment;
  children: string;
  ref: Ref<HTMLHeadingElement>;
}) {
  return (
    <Flex gap={3} align="center" wrap="wrap">
      <Heading
        ref={ref}
        tabIndex={-1}
        as="h3"
        size="md"
        outline="none"
        scrollMarginTop={4}
      >
        {children}
      </Heading>
      <EnvironmentBadge environment={environment} />
    </Flex>
  );
}
