import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

export async function withZls(server, root, config, callback) {
  const child = spawn(server, ["--config-path", config], {
    cwd: root,
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  const pending = new Map();
  let nextId = 0;
  let buffered = Buffer.alloc(0);
  let failed;
  const fail = (error) => {
    failed = error;
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  };
  child.once("error", fail);
  child.stdin.once("error", fail);
  const closed = new Promise((resolve) =>
    child.once("close", (code) => {
      fail(new Error(`ZLS stopped with exit ${code}`));
      resolve();
    }),
  );
  const send = (message) => {
    const body = JSON.stringify({ jsonrpc: "2.0", ...message });
    child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  };
  child.stdout.on("data", (chunk) => {
    try {
      buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk;
      while (buffered.length) {
        const end = buffered.indexOf("\r\n\r\n");
        if (end < 0) break;
        const size = Number(/^Content-Length: (\d+)/im.exec(buffered.subarray(0, end).toString())?.[1]);
        if (!Number.isSafeInteger(size) || size > 32 * 1024 * 1024) throw new Error("Invalid ZLS message length");
        if (buffered.length < end + 4 + size) break;
        const message = JSON.parse(buffered.toString("utf8", end + 4, end + 4 + size));
        buffered = buffered.subarray(end + 4 + size);
        const { id, method, result, error } = message;
        if (id === undefined) continue;
        if (method) {
          const configuration = message.params?.items?.map(() => null) ?? null;
          send({ id, result: configuration });
          continue;
        }
        const waiter = pending.get(id);
        pending.delete(id);
        if (error) waiter.reject(new Error(`ZLS request failed: ${JSON.stringify(error)}`));
        else waiter.resolve(result);
      }
    } catch (error) {
      fail(error);
      child.kill();
    }
  });
  const notify = (method, params) => send({ method, params });
  const request = (method, params) => {
    if (failed) throw failed;
    const id = ++nextId;
    const done = Promise.withResolvers();
    pending.set(id, done);
    send({ id, method, params });
    return done.promise;
  };
  try {
    const initialized = await request("initialize", {
      processId: null,
      rootUri: pathToFileURL(root).href,
      capabilities: {
        general: { positionEncodings: ["utf-16"] },
        textDocument: { declaration: { linkSupport: true } },
      },
    });
    if (
      (initialized.capabilities.positionEncoding ?? "utf-16") !== "utf-16" ||
      !initialized.capabilities.declarationProvider
    )
      throw new Error("ZLS does not support UTF-16 declaration locations");
    notify("initialized", {});
    return await callback(request, notify, initialized.capabilities.semanticTokensProvider.legend);
  } finally {
    child.kill();
    await closed;
  }
}

export function semanticTokens(data, legend) {
  const byPlace = new Map();
  let line = 1;
  let col = 1;
  for (let i = 0; i < (data?.length ?? 0); i += 5) {
    line += data[i];
    col = data[i] ? 1 + data[i + 1] : col + data[i + 1];
    const modifiers = legend.tokenModifiers.filter((_, j) => data[i + 4] & (1 << j));
    byPlace.set(`${line}:${col}`, {
      kind: legend.tokenTypes[data[i + 3]],
      declares: modifiers.includes("declaration"),
    });
  }
  return byPlace;
}
