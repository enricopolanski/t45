import { type ReactNode, useState } from "react";

/** What was just added, whose words are still to be written. */
let added: string | undefined;
export const expectWords = (of: string) => void (added = of);

/** Text to write in place, as wide as what it says. */
export function Words({
  value,
  label,
  color,
  isTitle = false,
  of,
  onFinish,
}: {
  readonly value: string;
  readonly label: string;
  readonly color?: string;
  readonly isTitle?: boolean;
  /** The state, transition or condition that has these words. */
  readonly of?: string;
  readonly onFinish: (value: string) => void;
}) {
  const [typed, setTyped] = useState<string>();
  const shown = typed ?? value;
  const finish = () => {
    if (typed?.trim() && typed.trim() !== value) onFinish(typed.trim());
    setTyped(undefined);
  };
  return (
    <span
      className="relative inline-grid min-w-10"
      style={{ color, fontWeight: isTitle ? 650 : 400, fontSize: isTitle ? 15 : 13 }}
    >
      <span className="invisible whitespace-pre" style={{ gridArea: "1 / 1", padding: "0 4px" }}>
        {shown}
      </span>
      <input
        aria-label={label}
        size={1}
        value={shown}
        className="w-full rounded hover:bg-[#eef2f6] focus:bg-[#eef2f6]"
        style={{ gridArea: "1 / 1", padding: "0 4px", borderBottom: "1px dotted #9aa5b1" }}
        autoFocus={of !== undefined && of === added}
        onFocus={({ target }) => {
          if (
            (of !== undefined && of === added) ||
            /^(…|new (step|process|data)|first step|something (happens|automatic)|it has an answer)/i.test(
              value,
            )
          )
            target.select();
          added = undefined;
        }}
        onChange={({ target }) => setTyped(target.value)}
        onBlur={finish}
        onKeyDown={({ key, currentTarget }) => {
          if (key === "Enter") currentTarget.blur();
          if (key === "Escape") setTyped(undefined);
        }}
      />
    </span>
  );
}

export function Small({
  children,
  label,
  onClick,
}: {
  readonly children: ReactNode;
  readonly label?: string;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      className="rounded px-1.5 hover:bg-[#eef2f6]"
      style={{ color: "#7b8794", fontSize: 12 }}
      onClick={onClick}
    >
      {children}
    </button>
  );
}
