// Kept as a compatibility export. ManagedSyncFacade is the only production
// synchronization implementation so Dashboard and MCP cannot drift apart.
export { ManagedSyncFacade as SyncCoordinator } from "./managed-sync-facade.mjs";
