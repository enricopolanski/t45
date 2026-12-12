import {
  ActorHost,
  methodOf,
  toJson,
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
  saved: string | HostSnapshot | null | undefined,
  now = 0,
) => {
  const sent: Wire[] = [];
  const transport: Transport = {
    now: () => now,
    send: (_to, wire) => {
      sent.push(wire);
    },
    schedule: () => {
      throw new Error("This actor has no timer provider.");
    },
    defect: (message) => {
      throw new Error(message);
    },
  };
  const host =
    saved == null
      ? ActorHost.start(implementation, id, transport)
      : ActorHost.restore(
          implementation,
          id,
          transport,
          typeof saved === "string" ? (JSON.parse(saved) as HostSnapshot) : saved,
        );
  const receive = (wire: Wire) => {
    host.receive(wire);
    return sent.splice(0);
  };
  return {
    waits: (handle: string) => host.waits(handle),
    receive,
    invoke: (method: string, argument: unknown) => {
      const handle = id.key + ":" + host.snapshot().turn;
      return receive({
        t: "invoke",
        method,
        argument: toJson(methodOf(implementation.definition, method).schemas.argument, argument),
        handle,
        key: handle,
        replyTo: { kind: "void" },
      });
    },
    pending: () => host.pendingCalls(),
    snapshot: () => JSON.stringify(host.snapshot()),
  };
};
