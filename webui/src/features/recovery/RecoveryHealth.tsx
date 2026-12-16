import { Box, chakra, Flex, SimpleGrid, Text } from "@chakra-ui/react";
import { FiAlertTriangle, FiCheck } from "react-icons/fi";
import {
  age,
  ago,
  at,
  day,
  environments,
  hour,
  names,
  type BackupStatus,
  type Environment,
} from "./dzdistroBackupsClient";

// Backups run daily. A day and a half without one means a run was missed.
const backupIsLate = 36 * hour;
const testIsOld = 30 * day;

type Tone = "good" | "warn" | "bad" | "plain";
type Reading = { tone: Tone; text: string; date?: string };
const toneColor = {
  good: "fg",
  warn: "fg.warning",
  bad: "fg.error",
  plain: "fg",
};

function Fact({
  label,
  reading: { tone, text, date },
}: {
  label: string;
  reading: Reading;
}) {
  return (
    <Flex
      fontSize="sm"
      columnGap={3}
      direction={{ base: "row", md: "column", xl: "row" }}
      justify={{ base: "space-between", md: "start" }}
    >
      <Text as="dt" color="fg.muted" flexShrink={0}>
        {label}
      </Text>
      <Box
        as="dd"
        color={toneColor[tone]}
        textAlign={{ base: "end", md: "start" }}
        title={date}
      >
        {tone !== "plain" && (
          <chakra.span
            display="inline-block"
            mr={1.5}
            verticalAlign="-0.125em"
            color={tone === "good" ? "fg.success" : undefined}
          >
            {tone === "good" ? (
              <FiCheck aria-hidden />
            ) : (
              <FiAlertTriangle aria-hidden />
            )}
          </chakra.span>
        )}
        {text}
      </Box>
    </Flex>
  );
}

function lastBackup({ latest }: BackupStatus): Reading {
  if (!latest) return { tone: "bad", text: "None recorded" };
  const late = age(latest.time) > backupIsLate;
  return {
    tone: late ? "warn" : "good",
    text: ago(latest.time) + (late ? ", overdue" : ""),
    date: at(latest.time),
  };
}

function nextBackup({ next }: BackupStatus): Reading {
  if (!next) return { tone: "warn", text: "Not scheduled" };
  return {
    tone: "plain",
    text: at(next.time) + (next.kind === "first" ? " (first run)" : ""),
  };
}

function restoreTest({ restore }: BackupStatus): Reading {
  switch (restore?.state) {
    case "verified": {
      const old = age(restore.time) > testIsOld;
      return {
        tone: old ? "warn" : "good",
        text: `Passed ${ago(restore.time)}${old ? ", test again" : ""}`,
        date: at(restore.time),
      };
    }
    case "failed":
      return { tone: "bad", text: "Failed" };
    case "running":
      return { tone: "plain", text: "Running now" };
    case "scheduled":
      return { tone: "plain", text: "Scheduled" };
    default:
      return { tone: "warn", text: "No passed test" };
  }
}

const loading: Reading = { tone: "plain", text: "…" };

export function RecoveryHealth({
  statuses,
  unavailable,
}: {
  statuses?: Record<Environment, BackupStatus>;
  unavailable: boolean;
}) {
  return (
    <SimpleGrid columns={{ base: 1, md: 2 }} gap={3}>
      {environments.map((environment) => {
        const status = statuses?.[environment];
        return (
          <Box
            key={environment}
            as="section"
            aria-label={`${names[environment]} backup health`}
            borderWidth="1px"
            borderRadius="md"
            px={4}
            py={3}
          >
            <Text fontWeight="semibold" fontSize="sm" mb={1}>
              {names[environment]}
            </Text>
            {unavailable || status?.unavailable ? (
              <Text fontSize="sm" color="fg.warning">
                Backup status is unavailable
              </Text>
            ) : (
              <SimpleGrid
                as="dl"
                columns={{ base: 1, md: 3, xl: 1 }}
                columnGap={4}
              >
                <Fact
                  label="Last backup"
                  reading={status ? lastBackup(status) : loading}
                />
                <Fact
                  label="Next backup"
                  reading={status ? nextBackup(status) : loading}
                />
                <Fact
                  label="Restore test"
                  reading={status ? restoreTest(status) : loading}
                />
              </SimpleGrid>
            )}
          </Box>
        );
      })}
    </SimpleGrid>
  );
}
