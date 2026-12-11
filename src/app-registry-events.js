const channel = typeof BroadcastChannel === "function"
  ? new BroadcastChannel("cas-app-registry")
  : null;

export function announceAppRegistryChange() {
  channel?.postMessage({ type: "changed" });
}

export function subscribeToAppRegistryChange(callback) {
  if (!channel) return () => {};
  const listener = (event) => {
    if (event.data?.type === "changed") callback();
  };
  channel.addEventListener("message", listener);
  return () => channel.removeEventListener("message", listener);
}
