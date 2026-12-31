/** Keeps actors in this process only: for tests, and for charts nobody has to find again. */
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import {
  type ActorStorage,
  isOfCode,
  rootOf,
  type SavedActor,
  type SavedCommand,
} from "./saved.ts";

const firstTimerAt = ({ timers }: SavedActor) => Math.min(...timers.map(({ dueAt }) => dueAt));

export function makeMemoryStorage(): ActorStorage {
  const actors = new Map<string, SavedActor>();
  const commands = new Map<string, SavedCommand[]>();
  const locks = new Map<string, Semaphore.Semaphore>();
  const lockOf = (root: string) => {
    const lock = locks.get(root) ?? Semaphore.makeUnsafe(1);
    locks.set(root, lock);
    return lock;
  };
  const listActive = () => [...actors.values()].filter(({ stop }) => !stop);
  return {
    commit: (root, command, change, save, after) =>
      Effect.gen(function* () {
        const target = command?.actor ?? root;
        const changed = yield* change({
          actors: [...actors.values()].filter(
            ({ id, stop }) =>
              rootOf(id) === root &&
              (!stop || id === root || id === target || target.startsWith(`${id}/`)),
          ),
          handled: command && commands.get(command.actor)?.find(({ id }) => id === command.id),
        });
        // Nothing is written until `save` is done, so there's nothing to take back if it fails.
        yield* save(changed.result);
        for (const actor of changed.actors) actors.set(actor.id, actor);
        for (const one of changed.commands) {
          const history = commands.get(one.actor) ?? [];
          history.push(one);
          commands.set(one.actor, history);
        }
        return changed.result;
      }).pipe(lockOf(root).withPermit, Effect.tap(after), Effect.uninterruptible),
    get: (id) => Effect.sync(() => actors.get(id)),
    history: (id) => Effect.sync(() => [...(commands.get(id) ?? [])]),
    listOpen: (chart) =>
      Effect.sync(() => listActive().filter((one) => one.chart === chart && !one.isAtEnd)),
    listDue: (by) =>
      Effect.sync(() =>
        listActive()
          .filter((one) => firstTimerAt(one) <= by)
          .sort((a, b) => firstTimerAt(a) - firstTimerAt(b)),
      ),
    listRunning: Effect.sync(() => listActive().filter(({ runs }) => runs.length)),
    nextTimerAt: (except) =>
      Effect.sync(() => {
        const others = listActive().filter(({ id }) => !except.includes(id));
        const at = Math.min(...others.map(firstTimerAt));
        return Number.isFinite(at) ? at : undefined;
      }),
    stopOtherCode: (code) =>
      Effect.sync(() => {
        for (const actor of listActive())
          if (!actor.isAtEnd && !isOfCode(actor.version, code))
            actors.set(actor.id, { ...actor, stop: { _tag: "Cancelled" } });
      }),
  };
}
