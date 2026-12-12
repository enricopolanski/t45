// @effect-diagnostics globalConsole:off globalDate:off
import type { Files } from "@cloudflare/sandbox";

/** One JSON line per event, which Workers Logs and `wrangler tail` show as fields. */
export const log = (event: string, fields: Record<string, unknown>) =>
  console.log(JSON.stringify({ event, ...fields }));

export const toIsoTime = (time: number) => new Date(time).toISOString();

/** Both scripts and agents use the largest container available by default. */
const INSTANCE = { vcpu: 4, memoryMib: 12_288, diskMb: 20_000 };

export const startContainer = (container: Container, enableInternet: boolean) =>
  container.start({ image: container.images["agent"]!, instance: INSTANCE, enableInternet });

export const stopContainer = async (
  container: Container,
  sandboxId: string,
  startedAt: number,
  details: Record<string, unknown>,
) => {
  let isDestroyed = true;
  try {
    await container.destroy();
  } catch (error) {
    isDestroyed = false;
    log("sandbox.destroy_failed", { sandboxId, error: String(error) });
  }
  log("sandbox.stop", {
    sandboxId,
    isDestroyed,
    instance: INSTANCE,
    startedAt: toIsoTime(startedAt),
    stoppedAt: toIsoTime(Date.now()),
    ...details,
  });
};

/** Writes each file at its absolute path, making the folders it needs first. */
export const writeFiles = async (
  files: Files,
  entries: ReadonlyArray<readonly [string, string | Uint8Array]>,
) => {
  const folders = new Set(entries.map(([path]) => path.slice(0, path.lastIndexOf("/"))));
  for (const folder of folders) if (folder !== "") await files.mkdir(folder, { recursive: true });
  for (const [path, content] of entries) await files.writeFile(path, content);
};
