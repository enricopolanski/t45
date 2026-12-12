import { type AnyStateMachine, createActor, type SnapshotFrom } from "xstate";

/** Only data crosses a transaction boundary. Restoring an unstarted actor never repeats entry effects. */
export const snapshotOf = <M extends AnyStateMachine>(machine: M, snapshot: SnapshotFrom<M>) =>
  JSON.stringify(machine.getPersistedSnapshot(snapshot));

export const restoreSnapshot = <M extends AnyStateMachine>(
  machine: M,
  encoded: string,
): SnapshotFrom<M> =>
  createActor<AnyStateMachine>(machine, {
    snapshot: JSON.parse(encoded),
  }).getSnapshot() as SnapshotFrom<M>;
