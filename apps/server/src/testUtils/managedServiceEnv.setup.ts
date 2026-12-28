import { SERVICE_LAUNCHER_CONTEXT_ENV } from "../cloud/serviceProtocol.ts";

// Agents inside a managed T3 service inherit its home and launcher context; CI has neither.
for (const name of [
  "T3CODE_HOME",
  "T3_BOOT_SERVICE_UNIT",
  SERVICE_LAUNCHER_CONTEXT_ENV,
  // Isolate synthetic turns from the host's live quota bridge and persistent lease journal.
  "T3_QUOTA_POOL_KEY_FILE",
  "T3_QUOTA_POOL_PORT",
  "T3_QUOTA_POOL_LEASE_STATE_FILE",
]) {
  delete process.env[name];
}
