import { assert, describe, it } from "@effect/vitest";

import { isKeyRefusal, runModel } from "./Provider.ts";

const key = (name: string, provider: string, isRefused = false) => ({ name, provider, isRefused });
const MODELS = [
  "anthropic/claude-opus-5-5#high",
  "openai/gpt-5.5",
  "opencode-go/deepseek-v4.1-flash",
];

describe("runModel", () => {
  it("takes the preferred model with every key of its provider no one refused", () => {
    const keys = [key("a1", "anthropic"), key("a2", "anthropic"), key("o1", "openai")];
    assert.deepStrictEqual(runModel(MODELS, keys), {
      model: MODELS[0],
      keys: [keys[0], keys[1]],
    });
  });

  it("skips a refused key, then falls back to the next model whose provider has one", () => {
    const keys = [key("a1", "anthropic", true), key("a2", "anthropic"), key("o1", "openai")];
    assert.deepStrictEqual(runModel(MODELS, keys)?.keys, [keys[1]]);
    const refused = [key("a1", "anthropic", true), key("o1", "openai")];
    assert.deepStrictEqual(runModel(MODELS, refused), { model: MODELS[1], keys: [refused[1]] });
  });

  it("ends at the last resort, past an agent without a fallback", () => {
    const keys = [key("a1", "anthropic", true), key("g1", "opencode-go")];
    assert.deepStrictEqual(runModel([MODELS[0]!, null, MODELS[2]!], keys), {
      model: MODELS[2],
      keys: [keys[1]],
    });
  });

  it("finds none when no model's provider has a key left", () => {
    assert.isNull(runModel(MODELS, [key("a1", "anthropic", true), key("x", "other")]));
  });
});

describe("isKeyRefusal", () => {
  it("counts invalid, unpaid, forbidden and capped keys, not a provider's own trouble", () => {
    assert.deepStrictEqual(
      [401, 402, 403, 429, 400, 500, 529, undefined].map((status) =>
        isKeyRefusal(status === undefined ? {} : { status }),
      ),
      [true, true, true, true, false, false, false, false],
    );
  });

  it("counts an account out of credit, which Anthropic answers with a 400", () => {
    const outOfCredit =
      "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";
    assert.isTrue(isKeyRefusal({ status: 400, message: outOfCredit }));
    assert.isFalse(
      isKeyRefusal({ status: 400, message: "messages: text content blocks must be non-empty" }),
    );
  });

  it("counts a quota refusal sent without an HTTP status", () => {
    assert.isTrue(
      isKeyRefusal({
        type: "provider.quota",
        message: "credit_balance_exhausted: You have no credits remaining.",
      }),
    );
    assert.isFalse(isKeyRefusal({ type: "provider.network", message: "Connection reset." }));
  });
});
