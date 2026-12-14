import { Box, Button, Field, Flex, Input, Stack, Text } from "@chakra-ui/react";
import { useState, type FormEvent } from "react";
import {
  errorText,
  request,
  type Environment,
  type TenantMatch,
} from "./dzdistroBackupsClient";

export const tenantSearchMinimum = 3;

// Finds a company by name, email or phone, so the operator does not need its tenant ID.
export function TenantFinder({
  environment,
  onPick,
}: {
  environment: Environment;
  onPick: (tenant: TenantMatch) => void;
}) {
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<{
    tenants: TenantMatch[];
    truncated: boolean;
  } | null>(null);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState("");
  // Counted in characters, as DZDistro counts them, not UTF-16 units.
  const tooShort = Array.from(query.trim()).length < tenantSearchMinimum;
  const unprintable = /\p{Cc}/u.test(query);

  async function search(event: FormEvent) {
    event.preventDefault();
    if (tooShort || unprintable || searching) return;
    setSearching(true);
    setError("");
    setFound(null);
    try {
      setFound(
        await request<{ tenants: TenantMatch[]; truncated: boolean }>({
          action: "find-tenants",
          environment,
          query: query.trim(),
        }),
      );
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSearching(false);
    }
  }

  return (
    <Stack gap={2}>
      <Box as="form" onSubmit={search}>
        <Flex gap={2} align="end" wrap="wrap">
          <Field.Root flex="1" minW="14rem">
            <Field.Label>Find the company</Field.Label>
            <Input
              type="search"
              maxLength={64}
              placeholder="Company name, email or phone"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setError("");
              }}
            />
          </Field.Root>
          <Button
            type="submit"
            variant="outline"
            loading={searching}
            disabled={tooShort || unprintable}
          >
            Search
          </Button>
        </Flex>
      </Box>
      {unprintable && (
        <Text role="status" color="fg.muted" fontSize="sm">
          Remove tabs and line breaks from the search.
        </Text>
      )}
      {tooShort && (
        <Text role="status" color="fg.muted" fontSize="sm">
          Type at least {tenantSearchMinimum} characters of the company name,
          owner email or phone number to search.
        </Text>
      )}
      {error && (
        <Text role="alert" color="fg.error" fontSize="sm">
          {error}
        </Text>
      )}
      {found && found.tenants.length === 0 && (
        <Text role="status" fontSize="sm">
          No company matches. Check the spelling, or try the phone number or
          email instead.
        </Text>
      )}
      {found && found.tenants.length > 0 && (
        <Stack gap={1} role="list" aria-label="Matching companies">
          {found.tenants.map((tenant) => (
            <Flex
              key={tenant.tenantId}
              role="listitem"
              gap={3}
              align="center"
              justify="space-between"
              wrap="wrap"
              borderWidth="1px"
              borderRadius="md"
              px={3}
              py={2}
            >
              <Box minW="0">
                <Text fontWeight="medium">{tenant.name}</Text>
                <Text color="fg.muted" fontSize="sm">
                  {[
                    tenant.slug,
                    tenant.email,
                    tenant.phone,
                    `tenant ID ${tenant.tenantId}`,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </Text>
              </Box>
              <Button
                size="sm"
                variant="outline"
                aria-label={`Use ${tenant.name}, tenant ID ${tenant.tenantId}`}
                onClick={() => onPick(tenant)}
              >
                Use this company
              </Button>
            </Flex>
          ))}
          {found.truncated && (
            <Text role="status" color="fg.muted" fontSize="sm">
              Only the first {found.tenants.length} matches are shown. Type more
              of the name, email or phone to narrow the list.
            </Text>
          )}
        </Stack>
      )}
    </Stack>
  );
}
