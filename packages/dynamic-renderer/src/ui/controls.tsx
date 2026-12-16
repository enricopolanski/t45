import type {
  ButtonHTMLAttributes,
  InputHTMLAttributes,
  ReactNode,
  SelectHTMLAttributes,
} from "react";

const controlClass =
  "h-7 w-full min-w-0 rounded border border-line bg-field px-2 text-ink placeholder:text-dim/70 disabled:opacity-60";

const buttonTones = {
  plain: "border-line bg-raised hover:border-dim",
  primary: "border-live bg-live font-semibold text-black hover:brightness-110",
  quiet: "border-transparent text-dim hover:bg-raised hover:text-ink",
} as const;

export function Button({
  tone = "plain",
  className = "",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { readonly tone?: keyof typeof buttonTones }) {
  return (
    <button
      type="button"
      className={`inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded border px-2.5 whitespace-nowrap disabled:opacity-40 ${buttonTones[tone]} ${className}`}
      {...props}
    />
  );
}

export function TextInput({
  isCode = false,
  ...props
}: InputHTMLAttributes<HTMLInputElement> & { readonly isCode?: boolean }) {
  return (
    <input
      type="text"
      spellCheck={false}
      className={`${controlClass} ${isCode ? "font-mono text-xs" : ""}`}
      {...props}
    />
  );
}

export function Select<Value extends string>({
  options,
  value,
  onSelect,
  ...props
}: Omit<SelectHTMLAttributes<HTMLSelectElement>, "onSelect" | "value"> & {
  readonly options: readonly { readonly value: Value; readonly label: string }[];
  readonly value: Value;
  readonly onSelect: (value: Value) => void;
}) {
  return (
    <select
      className={controlClass}
      value={value}
      onChange={({ target }) => {
        const option = options.find((option) => option.value === target.value);
        if (option) onSelect(option.value);
      }}
      {...props}
    >
      {options.map(({ value, label }) => (
        <option key={value} value={value}>
          {label}
        </option>
      ))}
    </select>
  );
}

export function Checkbox({
  label,
  isChecked,
  onCheck,
  isDisabled = false,
}: {
  readonly label: ReactNode;
  readonly isChecked: boolean;
  readonly onCheck: (isChecked: boolean) => void;
  readonly isDisabled?: boolean;
}) {
  return (
    <label className="flex items-center gap-2 py-0.5 has-disabled:opacity-60">
      <input
        type="checkbox"
        className="size-3.5 accent-live"
        checked={isChecked}
        disabled={isDisabled}
        onChange={({ target }) => onCheck(target.checked)}
      />
      {label}
    </label>
  );
}

export function Labeled({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <label className="grid gap-1">
      <span className="text-dim">{label}</span>
      {children}
    </label>
  );
}

export function Section({
  title,
  action,
  children,
}: {
  readonly title: string;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="grid gap-2 border-b border-line px-3 py-3 last:border-b-0">
      <header className="flex h-6 items-center justify-between">
        <h3 className="font-semibold">{title}</h3>
        {action}
      </header>
      {children}
    </section>
  );
}
