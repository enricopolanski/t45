import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { AGENT_PROTOCOL, AgentRunInput, MESSAGE } from "./AgentProgram.ts";
import { AutomationId } from "./Automation.ts";
import { checkProtocolEvent, checkProtocolValue, ProgramProtocol } from "./Program.ts";

const encode = Schema.encodeSync(Schema.toCodecJson(AgentRunInput));
const encodeProtocol = Schema.encodeSync(ProgramProtocol);
const accepts = (value: unknown) =>
  Result.isSuccess(checkProtocolValue(AGENT_PROTOCOL.input, value as never));

describe("AgentProgram", () => {
  it("takes the runs and conversations the app starts", () => {
    assert.isTrue(
      accepts(
        encode({
          title: "Weekly report",
          message: { text: "Write it", attachments: [] },
          uploader: null,
          resultSchema: { type: "object", required: ["total"] },
          queue: { name: "reports", maxRuns: 1 },
          origin: {
            kind: "automation",
            trigger: {
              type: "step",
              ticketId: "ticket-1",
              stepId: "step-1",
              automationId: AutomationId.make("automation-1"),
              startedByActorId: "user-1",
              isAutomatic: true,
            },
          },
        }),
      ),
    );
    assert.isTrue(
      accepts(
        encode({
          title: null,
          message: null,
          uploader: null,
          resultSchema: null,
          queue: null,
          origin: { kind: "conversation", ownerUserId: "user-1", projectId: null, stepId: null },
        }),
      ),
    );
  });

  it("refuses an input that is neither", () => {
    assert.isFalse(
      accepts({ title: null, message: null, uploader: null, origin: { kind: "elsewhere" } }),
    );
    assert.isFalse(
      accepts({ title: 1, message: null, uploader: null, origin: { kind: "automation" } }),
    );
  });

  it("takes a message by the id its chat holds it under", () => {
    assert.isTrue(
      Result.isSuccess(
        checkProtocolEvent(AGENT_PROTOCOL, { type: MESSAGE, payload: { inputId: "i-1" } }),
      ),
    );
    assert.isTrue(
      Result.isFailure(
        checkProtocolEvent(AGENT_PROTOCOL, { type: MESSAGE, payload: { text: "Hi" } }),
      ),
    );
  });

  it("ends with the answer, report and result of the run", () => {
    const ends = (output: unknown) =>
      Result.isSuccess(checkProtocolValue(AGENT_PROTOCOL.output, output as never));
    assert.isTrue(ends({ answer: "Done.", report: null, result: { total: 3 } }));
    assert.isTrue(ends({ answer: null, report: null, result: null }));
    assert.isFalse(ends({ answer: "Done." }));
  });

  it("is a protocol a program version stores", () => {
    assert.doesNotThrow(() => encodeProtocol(AGENT_PROTOCOL));
  });
});
