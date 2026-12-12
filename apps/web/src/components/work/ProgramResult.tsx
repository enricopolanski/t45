import type { Execution } from "@t45/contracts/models/Program";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { useTranslation } from "~/i18n/locale";

const readData = Schema.decodeOption(Schema.fromJsonString(Schema.Json));
export const readMessageData = (text: string) =>
  Option.getOrElse(readData(text), () => text || null);

export const programStatuses = {
  running: "Running",
  failed: "Failed",
  stopped: "Stopped",
  completed: "Completed",
} as const;
export function MessageData({ data }: { readonly data: unknown }) {
  if (data === undefined) return null;
  return (
    <pre className="mt-1 whitespace-pre-wrap break-words font-sans">
      {typeof data === "string" ? data : JSON.stringify(data, null, 2)}
    </pre>
  );
}

export function ProgramResult({ execution }: { readonly execution: Execution }) {
  const t = useTranslation();
  return (
    <>
      {execution.events.map((event, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- Events are appended in delivery order.
        <div key={index} className="mt-2">
          <span className="text-muted-foreground">{event.type}</span>
          <MessageData data={event.data} />
        </div>
      ))}
      {execution.output !== undefined && (
        <div className="mt-2">
          <span className="text-muted-foreground">{t("Output")}</span>
          <MessageData data={execution.output} />
        </div>
      )}
    </>
  );
}
