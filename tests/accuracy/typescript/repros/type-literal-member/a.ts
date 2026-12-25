// `close` opens `run`; its references are complete but miss the call.
export function run(store: { close(): void }) {
  store.close();
}
