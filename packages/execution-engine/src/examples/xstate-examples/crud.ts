import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const Entry = Schema.Struct({ id: Schema.String, name: Schema.String, surname: Schema.String });

function draft({ nameDraft: name, surnameDraft: surname }: Directory) {
  return name.trim() || surname.trim() ? { name, surname } : undefined;
}
class Directory extends Core.State<Directory>()("directory", {
  entries: Schema.Array(Entry),
  selectedId: Schema.NullOr(Schema.String),
  filter: Schema.String,
  nameDraft: Schema.String,
  surnameDraft: Schema.String,
  nextId: Schema.Number,
}) {}

class Crud extends Core.Program<Crud>()("Crud", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("filter", { payload: { value: Schema.String } }),
    Core.Message.make("name", { payload: { value: Schema.String } }),
    Core.Message.make("surname", { payload: { value: Schema.String } }),
    Core.Message.make("select", { payload: { id: Schema.String } }),
    Core.Message.make("create"),
    Core.Message.make("update"),
    Core.Message.make("delete"),
  ),
}) {}

const chart = Crud.statechart({
  state: Directory,
  transitions: [
    Core.transition({ from: Directory, tag: "filter", to: Directory }),
    Core.transition({ from: Directory, tag: "name", to: Directory }),
    Core.transition({ from: Directory, tag: "surname", to: Directory }),
    Core.transition({ from: Directory, tag: "select", to: Directory }),
    Core.transition({ from: Directory, tag: "create", to: Directory }),
    Core.transition({ from: Directory, tag: "update", to: Directory }),
    Core.transition({ from: Directory, tag: "delete", to: Directory }),
  ],
});

export const initial = new Directory({
  entries: [
    { id: "entry-0", name: "Hans", surname: "Emil" },
    { id: "entry-1", name: "Max", surname: "Mustermann" },
    { id: "entry-2", name: "Roman", surname: "Tisch" },
  ],
  selectedId: null,
  filter: "",
  nameDraft: "",
  surnameDraft: "",
  nextId: 3,
});
export const machine = chart.implement({
  reducers: {
    filter: ({ state, payload }) => new Directory({ ...state, filter: payload.value }),
    name: ({ state, payload }) => new Directory({ ...state, nameDraft: payload.value }),
    surname: ({ state, payload }) => new Directory({ ...state, surnameDraft: payload.value }),
    select: ({ state, payload }) => {
      const entry = state.entries.find((item) => item.id === payload.id);
      return entry
        ? new Directory({
            ...state,
            selectedId: entry.id,
            nameDraft: entry.name,
            surnameDraft: entry.surname,
          })
        : state;
    },
    create: ({ state }) => {
      const entry = draft(state);
      return entry
        ? new Directory({
            ...state,
            nextId: state.nextId + 1,
            entries: [...state.entries, { id: "entry-" + state.nextId, ...entry }],
          })
        : state;
    },
    update: ({ state }) => {
      const entry = draft(state);
      return entry && state.selectedId
        ? new Directory({
            ...state,
            entries: state.entries.map((item) =>
              item.id === state.selectedId ? { ...item, ...entry } : item,
            ),
          })
        : state;
    },
    delete: ({ state }) =>
      state.selectedId
        ? new Directory({
            ...state,
            entries: state.entries.filter((item) => item.id !== state.selectedId),
            selectedId: null,
            nameDraft: "",
            surnameDraft: "",
          })
        : state,
  },
});
