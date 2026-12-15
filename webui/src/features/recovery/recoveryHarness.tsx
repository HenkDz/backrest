import { useState } from "react";
import { DZDistroTenantRecovery } from "./DZDistroTenantRecovery";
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
      advanced={(tools) => tools}
    />
  );
}
