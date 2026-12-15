import { Box, Button, chakra, Code, Flex, Stack, Text } from "@chakra-ui/react";
import { useEffect, useRef } from "react";
import { companyLabel } from "./DZDistroTenantFinder";
import { Details, Problem, Working } from "./RecoveryParts";
import {
  OperationResult,
  PreviewResult,
  ResultHeading,
  type LoadedPreview,
} from "./RecoveryResult";
import {
  names,
  type Capabilities,
  type Environment,
  type Operation,
} from "./dzdistroBackupsClient";

// A restore that was sent to DZDistro, with the preview it was confirmed from.
export type Restore = {
  preview: LoadedPreview;
  // Unknown until DZDistro answers for this preview.
  operation: Operation | null;
  error: unknown;
};
export type OnRestore = (
  update: (current: Restore | null) => Restore | null,
) => void;

// Without an answer, or while it runs, the outcome is still open.
export const unsettled = (restore: Restore | null) =>
  restore !== null &&
  (!restore.operation || restore.operation.state === "running");

export type OperationReply = {
  operation?: Operation | null;
  version: Capabilities["version"];
};

// An answer counts only when it is about this very preview.
export function operationFor(preview: LoadedPreview, reply: OperationReply) {
  const { operation } = reply;
  if (!operation) return null;
  if (
    reply.version !== preview.bridgeVersion ||
    operation.previewId !== preview.id ||
    operation.tenantId !== preview.tenantId ||
    operation.snapshotId !== preview.snapshotId ||
    operation.mode !== preview.mode
  )
    throw new Error("The operation reply did not match this preview.");
  return operation;
}

export function RestoreOutcome({
  environment,
  restore: { preview, operation, error },
  applying,
  checking,
  onCheck,
  onDismiss,
  onReverse,
}: {
  environment: Environment;
  restore: Restore;
  applying: boolean;
  checking: boolean;
  onCheck: () => void;
  onDismiss: () => void;
  onReverse?: (operation: string) => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const unknown = !operation && !applying;
  const open = !operation || operation.state === "running";

  // The result opens below the form, so take the reader to it.
  useEffect(() => {
    heading.current?.focus();
  }, [preview.id, operation?.id, operation?.state]);

  return (
    <Stack gap={4} borderTopWidth="1px" pt={6}>
      <ResultHeading ref={heading} environment={environment}>
        {applying ? "In progress" : "What happened"}
      </ResultHeading>
      {/* The form may already show another company. */}
      {!operation && (
        <Text>
          {preview.mode === "reverse" ? "Undoing a restore" : "The restore"} for{" "}
          <chakra.span fontWeight="semibold">
            {companyLabel(preview.company)}
          </chakra.span>
          .
        </Text>
      )}
      {(unknown || error !== null) && (
        <Problem
          title={
            unknown
              ? "It is not certain what happened. Check before trying again."
              : undefined
          }
          error={error ?? "DZDistro has not answered yet."}
          onRetry={unknown ? onCheck : undefined}
          retryLabel="Check what happened"
          retrying={checking}
        />
      )}
      {operation && (
        <OperationResult
          environment={environment}
          operation={operation}
          company={preview.company}
          onReverse={
            operation.state === "applied" && onReverse
              ? () => onReverse(operation.id)
              : undefined
          }
        />
      )}
      {open && (
        <Text fontSize="sm" color="fg.muted">
          Preview ID, to keep until the outcome is known:{" "}
          <Code overflowWrap="anywhere" whiteSpace="normal">
            {preview.id}
          </Code>
        </Text>
      )}
      {open && !applying && (
        <Flex gap={3} wrap="wrap">
          {operation && (
            <Button variant="outline" loading={checking} onClick={onCheck}>
              Check again
            </Button>
          )}
          <Button
            variant="outline"
            h="auto"
            minH={10}
            py={2}
            whiteSpace="normal"
            disabled={checking}
            onClick={onDismiss}
          >
            Dismiss, I have kept the preview ID
          </Button>
        </Flex>
      )}
      {applying && (
        <Working timed>
          DZDistro is changing the {names[environment].toLowerCase()} data. Keep
          this page open.
        </Working>
      )}
      <Details label="The preview this was based on">
        <Box pt={2}>
          <PreviewResult
            environment={environment}
            preview={preview}
            switchedOn
            submitted
            onVerified={() => {}}
          />
        </Box>
      </Details>
    </Stack>
  );
}
