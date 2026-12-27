import { ChartAutomationId } from "@t45/contracts/models/ChartAutomation";
import type {
  Blueprint,
  BlueprintProgram,
  ProgramImplementation,
} from "@t45/contracts/models/Blueprint";
import { canUse, parseModelReference } from "@t45/contracts/models/Agent";
import { getProgramsOf } from "@t45/dynamic-renderer/model/blueprint";
import { updateProgram } from "@t45/dynamic-renderer/model/editBlueprint";
import {
  drawProgram,
  findContractGaps,
  findRestarts,
  followContract,
  getContract,
  getProgramPath,
  readContract,
} from "@t45/dynamic-renderer/model/programs";
import {
  ProgramAgent,
  ProgramChoices,
  ProgramCode,
  ProgramDrawing,
  ProgramNote,
  ProgramPanel,
} from "@t45/dynamic-renderer/ProgramPanel";
import { toTitle } from "@t45/dynamic-renderer/words";
import { useState } from "react";

import { describeFailure } from "../../lib/failures";
import { api } from "../../rpc/api";
import {
  agentSetup,
  agentsList,
  chartAutomationList,
  watchChartAutomation,
} from "../../state/agents";
import { appAtomRegistry } from "../../state/atomRegistry";
import { useApiQuery } from "../../state/rpc";
import { useSession } from "../../state/session";
import type { Draft } from "./chartAutomations.logic";
import type { Place } from "./programPlaces";
import { useHighlighted } from "./SourceEditor";

/** Reads what does the work of the program at the last place, starting from the chart on the page. */
export function ProgramPreview({
  id,
  draft,
  look,
  onLook,
  onEdit,
  onOpen,
}: {
  /** The chart on the page, as it is being edited: people decide here what does its programs' work. */
  readonly id: string;
  readonly draft: Draft;
  readonly look: ReadonlyArray<Place>;
  readonly onLook: (look: ReadonlyArray<Place>) => void;
  readonly onEdit: (change: (blueprint: Blueprint) => Blueprint) => void;
  /** Goes to the page of what does the work of the program at the last place. */
  readonly onOpen: (program: BlueprintProgram) => void;
}) {
  const [isChoosing, setIsChoosing] = useState(false);
  const { chart, step } = look.at(-1)!;
  const isOnPage = chart === id;
  const outer = useApiQuery(
    isOnPage ? null : watchChartAutomation({ id: ChartAutomationId.make(chart) }),
  );
  const { title, blueprint, files } = (isOnPage ? draft : outer.data) ?? {};
  const program = blueprint && getProgramsOf(blueprint, step)[0];
  const implementation = program?.implementation;

  const inner = useApiQuery(
    implementation?.type === "statechart"
      ? watchChartAutomation({ id: ChartAutomationId.make(implementation.id) })
      : null,
  );
  const agent = useApiQuery(
    implementation?.type === "agent" ? agentSetup({ agentId: implementation.id }) : null,
  );
  const path = program && getProgramPath(program.name);
  const source = path && files?.[path];
  const colored = useHighlighted(source ?? "");

  const onClose = () => onLook([]);
  if (blueprint === undefined || program === undefined) {
    const isLoading = !isOnPage && outer.data === null && outer.error === null;
    return (
      <ProgramPanel onClose={onClose}>
        <ProgramNote>
          {isLoading ? "Loading…" : (outer.error ?? "This step doesn't do any work any more.")}
        </ProgramNote>
      </ProgramPanel>
    );
  }

  const contract = getContract(blueprint, program);
  const actual = inner.data && readContract(inner.data.blueprint);
  const error = inner.error ?? agent.error;
  const { name } = program;
  const isOpen = isChoosing || implementation === undefined;
  const choose = (implementation: ProgramImplementation) => {
    onEdit((blueprint) => updateProgram(blueprint, name, { implementation }));
    setIsChoosing(false);
  };
  return (
    <ProgramPanel
      program={program}
      contract={contract}
      before={
        look.length > 1 && title !== undefined
          ? { title, onBack: () => onLook(look.slice(0, -1)) }
          : undefined
      }
      gaps={
        inner.data && actual && !isOpen
          ? [...findContractGaps(contract, actual), ...findRestarts(inner.data.blueprint)]
          : []
      }
      onTakeOver={
        isOnPage && actual
          ? () => onEdit((blueprint) => followContract(blueprint, step, name, actual))
          : undefined
      }
      onOpen={
        isOpen || implementation.type === "user" || error !== null
          ? undefined
          : () => onOpen(program)
      }
      onChange={isOnPage && !isOpen ? () => setIsChoosing(true) : undefined}
      onClose={onClose}
    >
      {isOpen ? (
        isOnPage ? (
          <Choices id={id} blueprint={blueprint} program={program} onChoose={choose} />
        ) : (
          <ProgramNote>
            Nobody has decided yet how this is done. Open {title} to choose.
          </ProgramNote>
        )
      ) : error !== null ? (
        <ProgramNote>{error}</ProgramNote>
      ) : implementation.type === "statechart" ? (
        inner.data ? (
          <ProgramDrawing
            key={inner.data.id}
            blueprint={inner.data.blueprint}
            onShowProgram={(step) => onLook([...look, { chart: implementation.id, step }])}
          />
        ) : (
          <ProgramNote>Loading…</ProgramNote>
        )
      ) : implementation.type === "agent" ? (
        agent.data ? (
          <ProgramAgent
            name={agent.data.name}
            model={parseModelReference(agent.data.model).slug}
            instructions={agent.data.instructions}
          />
        ) : (
          <ProgramNote>Loading…</ProgramNote>
        )
      ) : implementation.type === "code" ? (
        <ProgramCode path={path!} source={source} colored={colored} />
      ) : (
        <ProgramNote>
          T45 sends a user what this gets, and waits for one of the answers above.
        </ProgramNote>
      )}
    </ProgramPanel>
  );
}

function Choices({
  id,
  blueprint,
  program,
  onChoose,
}: {
  readonly id: string;
  readonly blueprint: Blueprint;
  readonly program: BlueprintProgram;
  readonly onChoose: (implementation: ProgramImplementation) => void;
}) {
  const statecharts = useApiQuery(chartAutomationList);
  const agents = useApiQuery(agentsList);
  const userId = useSession()?.userId;
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string>();
  const draw = async () => {
    setIsBusy(true);
    setError(undefined);
    try {
      const { id } = await api("chartAutomations.create", {
        title: toTitle(program.name),
        blueprint: drawProgram(blueprint, program),
      });
      appAtomRegistry.refresh(chartAutomationList);
      onChoose({ type: "statechart", id });
    } catch (cause) {
      setError(describeFailure(cause));
      setIsBusy(false);
    }
  };
  return (
    <>
      <ProgramChoices
        statecharts={(statecharts.data ?? []).filter((one) => one.id !== id)}
        // An admin also lists other people's private agents, to manage them and never to run them.
        agents={(agents.data ?? []).flatMap((agent) =>
          agent.status === "active" && userId !== undefined && canUse(agent, userId)
            ? [{ id: agent.id, title: agent.name }]
            : [],
        )}
        isBusy={isBusy}
        onDraw={() => void draw()}
        onChoose={onChoose}
      />
      {error !== undefined && <ProgramNote>{error}</ProgramNote>}
    </>
  );
}
