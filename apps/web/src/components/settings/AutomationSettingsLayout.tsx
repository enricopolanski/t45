import type { ReactNode } from "react";

export function AutomationSettingsLayout({
  label,
  navigation,
  children,
}: {
  readonly label: string;
  readonly navigation: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-wrap overflow-y-auto">
      <nav
        aria-label={label}
        className="flex shrink-0 grow basis-60 flex-col gap-1 border-e px-3 py-4"
      >
        {navigation}
      </nav>
      <div className="min-w-0 shrink grow-[999] basis-120 p-6">{children}</div>
    </div>
  );
}

export function AutomationNavButton({
  isCurrent,
  onSelect,
  children,
}: {
  readonly isCurrent: boolean;
  readonly onSelect: () => void;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-current={isCurrent || undefined}
      onClick={onSelect}
      className={`flex min-h-8 items-center gap-2 rounded-md px-2 py-1 text-start text-sm ${
        isCurrent
          ? "bg-accent font-medium text-foreground"
          : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
      }`}
    >
      {children}
    </button>
  );
}
