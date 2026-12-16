import {
  Box,
  Button,
  chakra,
  Field,
  Flex,
  Input,
  Stack,
  Text,
} from "@chakra-ui/react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Details, Missing, Problem, Working } from "./RecoveryParts";
import {
  numericId,
  request,
  validId,
  type Company,
  type Environment,
  type TenantMatch,
} from "./dzdistroBackupsClient";

const tenantSearchMinimum = 3;
// Long enough that typing a name is usually one search. The panel allows 12 a
// minute.
const typingPause = 700;

// Counted in characters, as DZDistro counts them, not UTF-16 units.
const longEnough = (text: string) =>
  Array.from(text.trim()).length >= tenantSearchMinimum;
const unprintable = (text: string) => /\p{Cc}/u.test(text);
const searchable = (text: string) => longEnough(text) && !unprintable(text);

export const companyLabel = (company: Company) =>
  company.name ?? `Company ID ${company.tenantId}`;

// Slugs are unique, so two companies with the same name still look different.
function CompanyText({ company }: { company: Company }) {
  return (
    <Box minW={0} flex="1" textAlign="start">
      <Text fontWeight="semibold" overflowWrap="anywhere">
        {companyLabel(company)}
      </Text>
      <Text color="fg.muted" fontSize="sm" overflowWrap="anywhere">
        {company.name
          ? [company.slug, company.email, company.phone]
              .filter(Boolean)
              .join(" · ")
          : "Entered by ID. Check that it is the right company."}
      </Text>
    </Box>
  );
}

function CompanyById({ onPick }: { onPick: (company: Company) => void }) {
  const [id, setId] = useState("");
  const missing = !id
    ? ""
    : !numericId.test(id)
      ? `“${id}” is not a company ID. A company ID is a whole number, such as 42.`
      : !validId(id)
        ? "This number is larger than any company ID."
        : "";
  return (
    <Box
      as="form"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        if (validId(id)) onPick({ tenantId: id });
      }}
    >
      <Flex gap={2} align="end">
        <Field.Root flex="1" maxW="16rem" invalid={missing !== ""}>
          <Field.Label>Company ID</Field.Label>
          <Input
            inputMode="numeric"
            autoComplete="off"
            value={id}
            onChange={(event) => setId(event.target.value.trim())}
          />
        </Field.Root>
        <Button type="submit" variant="outline" disabled={!validId(id)}>
          Use this ID
        </Button>
      </Flex>
      <Box mt={1}>
        <Missing>{missing}</Missing>
      </Box>
    </Box>
  );
}

// Finds a company by name, email or phone. The ID is only the way in when
// search is switched off, or when the company no longer exists today.
export function CompanyPicker({
  environment,
  canSearch,
  company,
  onChange,
  query,
  onQuery,
}: {
  environment: Environment;
  canSearch: boolean;
  company?: Company;
  onChange: (company?: Company) => void;
  query: string;
  onQuery: (query: string) => void;
}) {
  const [found, setFound] = useState<{
    tenants: TenantMatch[];
    truncated: boolean;
  } | null>(null);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const read = useRef<AbortController | null>(null);
  const pause = useRef<number | undefined>(undefined);
  const input = useRef<HTMLInputElement>(null);
  const change = useRef<HTMLButtonElement>(null);
  const moveFocus = useRef(false);

  function stop() {
    window.clearTimeout(pause.current);
    read.current?.abort();
    read.current = null;
    setSearching(false);
  }
  useEffect(
    () => () => {
      window.clearTimeout(pause.current);
      read.current?.abort();
    },
    [],
  );
  // Picking and changing replace the control that had focus.
  useEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    (company ? change : input).current?.focus();
  }, [company]);

  async function search(text: string) {
    stop();
    const controller = new AbortController();
    read.current = controller;
    setSearching(true);
    setError(null);
    setFound(null);
    try {
      const result = await request<{
        tenants: TenantMatch[];
        truncated: boolean;
      }>(
        { action: "find-tenants", environment, query: text.trim() },
        controller.signal,
      );
      if (!controller.signal.aborted) setFound(result);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure);
    } finally {
      if (read.current === controller) {
        read.current = null;
        setSearching(false);
      }
    }
  }

  function type(text: string) {
    stop();
    setError(null);
    setFound(null);
    onQuery(text);
    if (searchable(text))
      pause.current = window.setTimeout(() => void search(text), typingPause);
  }

  function pick(next?: Company) {
    stop();
    moveFocus.current = true;
    onChange(next);
  }

  if (company)
    return (
      <Flex
        gap={3}
        align="center"
        borderWidth="1px"
        borderRadius="md"
        bg="bg.subtle"
        px={4}
        py={3}
      >
        <CompanyText company={company} />
        <Button
          ref={change}
          size="sm"
          variant="outline"
          aria-label={`Change company, now ${companyLabel(company)}`}
          onClick={() => pick()}
        >
          Change
        </Button>
      </Flex>
    );

  if (!canSearch)
    return (
      <Stack gap={2}>
        <Text color="fg.muted" fontSize="sm">
          Search by name, email or phone is not switched on for this
          environment, so enter the company’s ID.
        </Text>
        <CompanyById onPick={pick} />
      </Stack>
    );

  return (
    <Stack gap={3}>
      <Box
        as="form"
        role="search"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          if (searchable(query) && !searching) void search(query);
        }}
      >
        <Flex gap={2}>
          <Input
            ref={input}
            type="search"
            size="lg"
            flex="1"
            minW={0}
            maxLength={64}
            autoComplete="off"
            aria-label="Find the company"
            placeholder="Name, email or phone"
            value={query}
            onChange={(event) => type(event.target.value)}
          />
          <Button
            type="submit"
            size="lg"
            variant="outline"
            // A phone searches while typing and has Enter on its keyboard.
            display={{ base: "none", sm: "inline-flex" }}
            disabled={!searchable(query)}
          >
            Search
          </Button>
        </Flex>
      </Box>
      <Missing>
        {unprintable(query)
          ? "Remove tabs and line breaks from the search."
          : query.trim() && !longEnough(query)
            ? `Type at least ${tenantSearchMinimum} characters.`
            : ""}
      </Missing>
      {searching && <Working>Searching companies…</Working>}
      {error !== null && (
        <Problem error={error} onRetry={() => void search(query)} />
      )}
      {found && found.tenants.length === 0 && (
        <Text role="status" fontSize="sm">
          No company matches “{query.trim()}”. Check the spelling, or try the
          phone number or email instead.
        </Text>
      )}
      {found && found.tenants.length > 0 && (
        <Box>
          <chakra.ul
            aria-label="Matching companies"
            listStyleType="none"
            borderWidth="1px"
            borderRadius="md"
            overflow="hidden"
          >
            {found.tenants.map((tenant) => (
              <chakra.li
                key={tenant.tenantId}
                _notFirst={{ borderTopWidth: "1px" }}
              >
                <Button
                  variant="ghost"
                  w="full"
                  h="auto"
                  px={4}
                  py={3}
                  borderRadius="0"
                  whiteSpace="normal"
                  fontWeight="normal"
                  focusRing="inside"
                  onClick={() => pick(tenant)}
                >
                  <CompanyText company={tenant} />
                </Button>
              </chakra.li>
            ))}
          </chakra.ul>
          <Text role="status" color="fg.muted" fontSize="sm" mt={2}>
            {found.truncated
              ? `Only the first ${found.tenants.length} matches are shown. Type more to narrow the list.`
              : found.tenants.length === 1
                ? "1 company matches."
                : `${found.tenants.length} companies match.`}
          </Text>
        </Box>
      )}
      <Details label="Company deleted or not listed?">
        <Stack gap={2} pt={2}>
          <Text color="fg.muted" fontSize="sm">
            Search covers the companies that exist today. If this one was
            removed after the backup, enter its ID.
          </Text>
          <CompanyById onPick={pick} />
        </Stack>
      </Details>
    </Stack>
  );
}
