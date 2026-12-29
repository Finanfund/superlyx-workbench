export function createSingletonHeartbeat({
  heartbeat,
  intervalMs = 10000,
  onTransientError = () => {},
  onOwnershipLost = () => {}
}) {
  if (typeof heartbeat !== "function") throw new TypeError("heartbeat must be a function.");
  let stopped = false;
  let running = false;
  let ownershipLost = false;

  async function pulse() {
    if (stopped || running || ownershipLost) return { status: "skipped" };
    running = true;
    try {
      await heartbeat();
      return { status: "ok" };
    } catch (error) {
      if (error?.code === "FILE_LOCK_OWNERSHIP_LOST") {
        ownershipLost = true;
        await onOwnershipLost(error);
        return { status: "ownership-lost" };
      }
      await onTransientError(error);
      return { status: "transient-error" };
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => void pulse(), intervalMs);
  timer.unref?.();
  return {
    pulse,
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    }
  };
}
