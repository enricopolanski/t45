import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { GroupField } from "./Field.ts";
import { localizeView } from "./Localization.ts";

describe("Localized views", () => {
  const price = {
    id: "unit_price",
    label: "Price",
    description: "Net, per piece.",
    type: "number",
    translations: {
      de: { label: "Preis" },
      it: { label: "Prezzo", description: "Netto, al pezzo." },
    },
  } as const;
  const view = {
    fields: [
      GroupField.make({
        id: "sales_units",
        label: "Units",
        type: "group",
        repeatable: true,
        fields: [price],
      }),
    ],
    metric: {
      label: { en: "Cost per pack", de: "Kosten je Packung", it: "Costo per confezione" },
      unit: "€",
    },
    comment: { body: "Hi", translations: { de: "Hallo", it: "Ciao" } },
  };

  it("show fields in the viewer's language at any depth, English elsewhere", () => {
    const german = localizeView(view, "de");
    const [group] = german.fields;
    assert.isTrue(Schema.is(GroupField)(group));
    assert.deepInclude(group?.fields[0], { label: "Preis", description: "Net, per piece." });
    assert.deepInclude(localizeView(view, "it").fields[0]?.fields[0], {
      label: "Prezzo",
      description: "Netto, al pezzo.",
    });
    assert.deepInclude(localizeView(view, "en").fields[0]?.fields[0], { label: "Price" });
  });

  it("pick each text's language and leave other translations alone", () => {
    assert.deepEqual(localizeView(view, "it").metric, { label: "Costo per confezione", unit: "€" });
    assert.deepEqual(localizeView(view, "en").metric, { label: "Cost per pack", unit: "€" });
    assert.deepEqual(localizeView(view, "de").comment, view.comment);
  });
});
