import {
  ActorHost,
  type ActorId,
  type HostSnapshot,
  type Transport,
  type Wire,
} from "shem/provider";

/**
 * Shem delivers to this turn's transaction. The caller interprets the returned requests and
 * commits them with the snapshot, so restoring a host never replays a runner invocation.
 */
export const openActor = (
  implementation: Parameters<typeof ActorHost.start>[0],
  id: ActorId<string>,
  saved: string | null | undefined,
  now = 0,
) => {
  const sent: Wire[] = [];
  const transport: Transport = {
    now: () => now,
    send: (_to, wire) => {
      sent.push(wire);
    },
    schedule: () => {
      throw new Error("Program charts have no timers.");
    },
    defect: (message) => {
      throw new Error(message);
    },
  };
  const host =
    saved == null
      ? ActorHost.start(implementation, id, transport)
      : ActorHost.restore(implementation, id, transport, JSON.parse(saved) as HostSnapshot);
  return {
    waits: (handle: string) => host.waits(handle),
    receive: (wire: Wire) => {
      host.receive(wire);
      return sent.splice(0);
    },
    turn: () => host.snapshot().turn,
    snapshot: () => JSON.stringify(host.snapshot()),
  };
};
