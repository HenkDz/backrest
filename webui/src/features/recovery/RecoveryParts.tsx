import {
  Alert,
  Badge,
  Button,
  chakra,
  Code,
  Flex,
  Spinner,
  Text,
  type BadgeProps,
} from "@chakra-ui/react";
import { useEffect, useState, type ReactNode } from "react";
import { FiChevronRight, FiRefreshCw } from "react-icons/fi";
import {
  errorText,
  names,
  RecoveryError,
  type Environment,
} from "./dzdistroBackupsClient";

// Production is always red and staging always blue, at every step.
export const environmentColor = {
  staging: "blue",
  production: "red",
} as const;

export function EnvironmentBadge({
  environment,
  ...rest
}: { environment: Environment } & BadgeProps) {
  return (
    <Badge
      colorPalette={environmentColor[environment]}
      variant="solid"
      {...rest}
    >
      {names[environment]}
    </Badge>
  );
}

// A disabled button always says what is missing.
export function Missing({ children }: { children: string }) {
  return children ? (
    <Text role="status" color="fg.muted" fontSize="sm">
      {children}
    </Text>
  ) : null;
}

export function Details({
  label,
  large,
  children,
}: {
  label: string;
  large?: boolean;
  children: ReactNode;
}) {
  return (
    <chakra.details
      minW={0}
      css={{ "&[open] > summary > svg": { transform: "rotate(90deg)" } }}
    >
      <chakra.summary
        display="inline-flex"
        alignItems="center"
        gap={1.5}
        py={1}
        cursor="pointer"
        listStyle="none"
        borderRadius="sm"
        focusRing="outside"
        color={large ? "fg" : "fg.muted"}
        fontSize={large ? "md" : "sm"}
        fontWeight={large ? "semibold" : "normal"}
        _hover={{ color: "fg" }}
        css={{ "&::-webkit-details-marker": { display: "none" } }}
      >
        <FiChevronRight aria-hidden />
        {label}
      </chakra.summary>
      {children}
    </chakra.details>
  );
}

export function Problem({
  error,
  title,
  onRetry,
  retryLabel = "Try again",
  retrying,
}: {
  error: unknown;
  title?: string;
  onRetry?: () => void;
  retryLabel?: string;
  retrying?: boolean;
}) {
  const code = error instanceof RecoveryError ? error.code : undefined;
  return (
    <Alert.Root status="error" role="alert">
      <Alert.Indicator />
      <Alert.Content gap={1} minW={0}>
        {title && <Alert.Title>{title}</Alert.Title>}
        <Alert.Description>
          {typeof error === "string" ? error : errorText(error)}
        </Alert.Description>
        {onRetry && (
          <Button
            size="sm"
            variant="outline"
            alignSelf="start"
            my={2}
            loading={retrying}
            onClick={onRetry}
          >
            <FiRefreshCw /> {retryLabel}
          </Button>
        )}
        {code && (
          <Details label="Details">
            <Text fontSize="sm">
              Code <Code>{code}</Code>
            </Text>
          </Details>
        )}
      </Alert.Content>
    </Alert.Root>
  );
}

export function Working({
  children,
  timed,
}: {
  children: ReactNode;
  timed?: boolean;
}) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!timed) return;
    const start = Date.now();
    const timer = window.setInterval(
      () => setElapsed(Math.floor((Date.now() - start) / 1000)),
      1000,
    );
    return () => window.clearInterval(timer);
  }, [timed]);
  return (
    <Flex gap={3} align="start" color="fg.muted" fontSize="sm">
      <Spinner size="sm" mt={0.5} flexShrink={0} />
      <Text role="status">{children}</Text>
      {elapsed >= 3 && (
        <Text aria-hidden fontVariantNumeric="tabular-nums">
          {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, "0")}
        </Text>
      )}
    </Flex>
  );
}
