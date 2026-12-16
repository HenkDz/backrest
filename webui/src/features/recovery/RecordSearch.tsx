import {
  Badge,
  Box,
  Button,
  chakra,
  Field,
  Flex,
  Input,
  Text,
} from "@chakra-ui/react";
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { FiCheck, FiPlus } from "react-icons/fi";
import { Missing, Problem, Working } from "./RecoveryParts";
import {
  at,
  RecoveryError,
  recordNames,
  request,
  type Company,
  type Environment,
  type Family,
  type PickedRecord,
  type RecordMatch,
  type Snapshot,
} from "./dzdistroBackupsClient";

const typeNames: Record<string, string> = {
  customer_order: "Customer order",
  supplier_order: "Supplier order",
  route_invoice: "Route invoice",
  sale_collection: "Sale collection",
  purchase_payment: "Supplier payment",
  driver_collection: "Driver collection",
};
const money = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 2 });
const withAmount: Family[] = ["orders", "invoices", "payments"];
const textLabels: Record<Family, string> = {
  orders: "Document number",
  invoices: "Document number",
  payments: "Payment or document number",
  stock_movements: "Document number",
  customers: "Customer name",
};

const sameRecord = (a: PickedRecord, b: PickedRecord) =>
  a.family === b.family && a.id === b.id;

function recordTitle(record: RecordMatch) {
  const movement = record.type.replaceAll("_", " ");
  const kind =
    record.family === "stock_movements"
      ? `Stock ${movement}`
      : (typeNames[record.type] ?? recordNames[record.family]);
  const name = record.family === "customers" ? record.party : record.number;
  return `${kind} ${name ?? `#${record.id}`}`;
}

function recordFacts(record: RecordMatch) {
  return [
    record.date && at(record.date),
    record.family !== "customers" && record.party,
    record.detail && record.family === "payments"
      ? `for ${record.detail}`
      : record.detail,
    record.amount &&
      `${money.format(record.amount as Intl.StringNumericLiteral)} ${record.currency ?? ""}`.trim(),
  ]
    .filter(Boolean)
    .join(" · ");
}

// Reads 1190.50, 1190,5 and 1 190,50. A thousands comma or dot leaves three
// decimals, so it is refused instead of guessed.
export function parseAmount(text: string) {
  const plain = text
    .replace(/\s/g, "")
    .replace(",", ".")
    .replace(/^0+(?=\d)/, "");
  return /^\d{1,15}(\.\d{1,2})?$/.test(plain) && Number(plain) > 0
    ? plain
    : null;
}

// Finds records inside the chosen company and backup by what the customer
// knows, and adds the chosen ones to the list the preview uses.
export function RecordSearch({
  environment,
  company,
  snapshot,
  family,
  typeField,
  records,
  onChange,
  onSearching,
  onUnavailable,
}: {
  environment: Environment;
  company?: Company;
  snapshot?: Snapshot;
  family: Family;
  typeField: ReactNode;
  records: PickedRecord[];
  onChange: (records: PickedRecord[]) => void;
  // The test database serves one preview or search at a time.
  onSearching: (searching: boolean) => void;
  onUnavailable: () => void;
}) {
  const [text, setText] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [found, setFound] = useState<{
    records: RecordMatch[];
    truncated: boolean;
  } | null>(null);
  const read = useRef<AbortController | null>(null);
  const busy = useRef(onSearching);
  busy.current = onSearching;

  // Matches belong to one company, one backup and one type of record.
  useEffect(() => {
    setFound(null);
    setError(null);
    return () => {
      read.current?.abort();
      read.current = null;
      setSearching(false);
      busy.current(false);
    };
  }, [company?.tenantId, snapshot?.id, family]);

  const hasAmount = withAmount.includes(family);
  const typedAmount = hasAmount ? amount.trim() : "";
  const exactAmount = parseAmount(typedAmount);
  const problem = /\p{Cc}/u.test(text)
    ? "Remove tabs and line breaks from the search."
    : from && to && from > to
      ? "The end date is before the start date."
      : typedAmount && !exactAmount
        ? "Write the amount without thousands separators, such as 1190.50."
        : !company
          ? "Find the company first."
          : !snapshot?.tenantEligible
            ? "This needs a backup that is ready for previews."
            : "";
  const empty = !text.trim() && !from && !to && !typedAmount;

  async function search() {
    if (problem || empty || searching) return;
    const controller = new AbortController();
    read.current = controller;
    setSearching(true);
    onSearching(true);
    setError(null);
    setFound(null);
    try {
      const result = await request<{
        records: RecordMatch[];
        truncated: boolean;
      }>(
        {
          action: "find-records",
          environment,
          tenantId: company?.tenantId,
          snapshotId: snapshot?.id,
          search: {
            family,
            text: text.trim() || null,
            from: from || null,
            // One date alone is one day.
            to: to || from || null,
            amount: exactAmount,
          },
        },
        controller.signal,
      );
      if (!controller.signal.aborted) setFound(result);
    } catch (failure) {
      if (controller.signal.aborted) return;
      // A bridge or relay without record search refuses the action itself.
      // The panel has already checked the values.
      if (
        failure instanceof RecoveryError &&
        (failure.code === "disabled" || failure.code === "invalid_request")
      )
        onUnavailable();
      else setError(failure);
    } finally {
      if (read.current === controller) {
        read.current = null;
        setSearching(false);
        onSearching(false);
      }
    }
  }

  function toggle(match: RecordMatch) {
    const { family, id } = match;
    onChange(
      records.some((record) => sameRecord(record, match))
        ? records.filter((record) => !sameRecord(record, match))
        : [...records, { family, id, label: recordTitle(match) }],
    );
  }

  return (
    <>
      <Box
        as="form"
        role="search"
        aria-label="Find records in this backup"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void search();
        }}
      >
        <Flex gap={3} align="end" flexWrap="wrap">
          {typeField}
          <Field.Root flex="2 1 14rem" w="auto">
            <Field.Label>{textLabels[family]}</Field.Label>
            <Input
              type="search"
              autoComplete="off"
              maxLength={64}
              placeholder={
                family === "customers"
                  ? "Any part of it"
                  : "Any part, such as 0042"
              }
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
          </Field.Root>
          <Field.Root flex="1 1 9rem" w="auto">
            <Field.Label>
              {family === "customers" ? "Created on" : "Date"}
            </Field.Label>
            <Input
              type="date"
              value={from}
              onChange={(event) => setFrom(event.target.value)}
            />
          </Field.Root>
          <Field.Root flex="1 1 9rem" w="auto">
            <Field.Label>Until (optional)</Field.Label>
            <Input
              type="date"
              value={to}
              onChange={(event) => setTo(event.target.value)}
            />
          </Field.Root>
          {hasAmount && (
            <Field.Root flex="1 1 8rem" w="auto">
              <Field.Label>Amount</Field.Label>
              <Input
                inputMode="decimal"
                autoComplete="off"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
              />
            </Field.Root>
          )}
          <Button
            type="submit"
            variant="outline"
            w={{ base: "full", sm: "auto" }}
            disabled={problem !== "" || empty || searching}
          >
            Find records
          </Button>
        </Flex>
      </Box>
      <Missing>
        {problem || (empty ? "Fill in at least one of these to search." : "")}
      </Missing>
      {searching && (
        <Working timed>
          Searching the backup. Opening it can take up to a minute. Nothing is
          being changed.
        </Working>
      )}
      {error !== null && (
        <Problem
          title="The search did not finish"
          error={error}
          onRetry={() => void search()}
        />
      )}
      {found && found.records.length === 0 && (
        <Text role="status" fontSize="sm">
          Nothing in this backup matches. Try less of the number, a wider range
          of dates, or another type of record.
        </Text>
      )}
      {found && found.records.length > 0 && (
        <Box>
          <chakra.ul
            aria-label="Matching records"
            listStyleType="none"
            borderWidth="1px"
            borderRadius="md"
            overflow="hidden"
          >
            {found.records.map((match) => {
              const picked = records.some((record) =>
                sameRecord(record, match),
              );
              return (
                <chakra.li key={match.id} _notFirst={{ borderTopWidth: "1px" }}>
                  <Button
                    variant="ghost"
                    w="full"
                    h="auto"
                    px={4}
                    py={3}
                    gap={3}
                    borderRadius="0"
                    whiteSpace="normal"
                    fontWeight="normal"
                    focusRing="inside"
                    aria-pressed={picked}
                    disabled={!picked && records.length >= 100}
                    onClick={() => toggle(match)}
                  >
                    <Box minW={0} flex="1" textAlign="start">
                      <Flex gap={2} align="center" wrap="wrap">
                        <Text fontWeight="semibold" overflowWrap="anywhere">
                          {recordTitle(match)}
                        </Text>
                        <Badge
                          colorPalette={
                            match.recreated || match.existsToday
                              ? "gray"
                              : "orange"
                          }
                        >
                          {match.recreated
                            ? "Already recreated"
                            : match.existsToday
                              ? "Still exists"
                              : "Missing today"}
                        </Badge>
                      </Flex>
                      <Text
                        color="fg.muted"
                        fontSize="sm"
                        overflowWrap="anywhere"
                      >
                        {recordFacts(match)}
                      </Text>
                    </Box>
                    <Flex gap={1.5} align="center" fontSize="sm" flexShrink={0}>
                      {picked ? <FiCheck /> : <FiPlus />}
                      {picked ? "Added" : "Add"}
                    </Flex>
                  </Button>
                </chakra.li>
              );
            })}
          </chakra.ul>
          <Text role="status" color="fg.muted" fontSize="sm" mt={2}>
            {found.truncated
              ? `Only the first ${found.records.length} matches are shown. Add a date, an amount or more of the number to narrow the list.`
              : found.records.length === 1
                ? "1 record matches."
                : `${found.records.length} records match.`}
          </Text>
        </Box>
      )}
    </>
  );
}
