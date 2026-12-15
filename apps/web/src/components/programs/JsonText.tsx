/** A value as JSON, so text reads apart from numbers and the rest. */
export function JsonText({ value }: { readonly value: unknown }) {
  return (
    <pre className="mt-1 whitespace-pre-wrap font-mono text-xs wrap-anywhere">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}
