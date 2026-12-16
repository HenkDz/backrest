import { useState } from "react";
import { DZDistroTenantRecovery } from "./DZDistroTenantRecovery";
import type { Restore } from "./RestoreOutcome";
import type { Environment, Snapshot } from "./dzdistroBackupsClient";

// Test only: the company workflow with one backup and no page around it.
export function RecoveryHarness({
  environment,
  snapshot,
}: {
  environment: Environment;
  snapshot?: Snapshot;
}) {
  const [query, setQuery] = useState("");
  const [restore, setRestore] = useState<Restore | null>(null);
  return (
    <DZDistroTenantRecovery
      environment={environment}
      backups={{
        usable: snapshot?.tenantEligible ? [snapshot] : [],
        newerUnusable: false,
        loading: false,
        error: null,
        reload: () => {},
      }}
      snapshot={snapshot?.tenantEligible ? snapshot : undefined}
      onSnapshot={() => {}}
      toolSnapshot={snapshot}
      query={query}
      onQuery={setQuery}
      restore={restore}
      onRestore={setRestore}
      advanced={(tools) => tools}
    />
  );
}
