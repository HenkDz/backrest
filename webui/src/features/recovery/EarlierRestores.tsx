import {
  Box,
  Button,
  Field,
  Flex,
  Heading,
  Input,
  NativeSelect,
  Stack,
  Text,
} from "@chakra-ui/react";
import { useState, type FormEvent } from "react";
import { Missing, Problem } from "./RecoveryParts";
import { OperationResult } from "./RecoveryResult";
import {
  names,
  operationId,
  request,
  type Capabilities,
  type Environment,
  type Operation,
} from "./dzdistroBackupsClient";

// Looks up an earlier restore, and starts the preview that undoes one.
export function EarlierRestores({
  environment,
  capability,
  onReverse,
}: {
  environment: Environment;
  capability: Capabilities;
  onReverse: (operation: string) => void;
}) {
  const [by, setBy] = useState<"previewId" | "operationId">("previewId");
  const [id, setId] = useState("");
  const [original, setOriginal] = useState("");
  const [operation, setOperation] = useState<Operation | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function check(event: FormEvent) {
    event.preventDefault();
    if (busy || !operationId.test(id)) return;
    setBusy(true);
    setError(null);
    setOperation(null);
    try {
      const result = await request<{ operation?: Operation | null }>({
        action: "status",
        environment,
        [by]: id,
      });
      setOperation(result.operation ?? null);
      if (!result.operation)
        setError("DZDistro has no record of a restore with this ID.");
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Stack gap={3}>
      <Heading as="h4" size="sm">
        Earlier restores
      </Heading>
      <Box as="form" onSubmit={check}>
        <Flex gap={2} wrap="wrap" align="end">
          {capability.version === 2 && (
            <Field.Root flex="1 1 9rem" w="auto">
              <Field.Label>Look up by</Field.Label>
              <NativeSelect.Root>
                <NativeSelect.Field
                  value={by}
                  onChange={(event) => {
                    setBy(
                      event.target.value === "operationId"
                        ? "operationId"
                        : "previewId",
                    );
                    setId("");
                  }}
                >
                  <option value="previewId">Preview ID</option>
                  <option value="operationId">Operation ID</option>
                </NativeSelect.Field>
                <NativeSelect.Indicator />
              </NativeSelect.Root>
            </Field.Root>
          )}
          <Field.Root flex="3 1 14rem" w="auto">
            <Field.Label>
              {by === "operationId"
                ? "Operation ID to check"
                : "Preview ID to check"}
            </Field.Label>
            <Input
              autoComplete="off"
              value={id}
              onChange={(event) => setId(event.target.value.trim())}
            />
          </Field.Root>
          <Button
            type="submit"
            variant="outline"
            loading={busy}
            disabled={!operationId.test(id)}
          >
            Check status
          </Button>
        </Flex>
      </Box>
      <Missing>
        {!id || operationId.test(id)
          ? ""
          : "A preview or operation ID is 32 characters of 0–9 and a–f."}
      </Missing>
      {error !== null && <Problem error={error} />}
      {operation && (
        <OperationResult
          environment={environment}
          operation={operation}
          onReverse={
            operation.state === "applied" && capability.reverseEnabled
              ? () => onReverse(operation.id)
              : undefined
          }
        />
      )}
      {capability.reverseEnabled ? (
        <>
          <Box
            as="form"
            onSubmit={(event: FormEvent) => {
              event.preventDefault();
              if (operationId.test(original)) onReverse(original);
            }}
          >
            <Flex gap={2} wrap="wrap" align="end">
              <Field.Root flex="3 1 14rem" w="auto">
                <Field.Label>Operation ID to undo</Field.Label>
                <Input
                  autoComplete="off"
                  value={original}
                  onChange={(event) => setOriginal(event.target.value.trim())}
                />
              </Field.Root>
              <Button
                type="submit"
                variant="outline"
                disabled={!operationId.test(original)}
              >
                Preview undo
              </Button>
            </Flex>
          </Box>
          <Missing>
            {!original || operationId.test(original)
              ? ""
              : "An operation ID is 32 characters of 0–9 and a–f."}
          </Missing>
        </>
      ) : (
        <Text color="fg.muted" fontSize="sm">
          Undoing a restore is switched off for {names[environment]}.
        </Text>
      )}
    </Stack>
  );
}
