import { type CalculatorLabels, formatCalculatorLabel } from "@t45/contracts/models/StepCalculator";
import type { StepResultValue } from "@t45/contracts/models/StepResultHistory";

export function formatStepResultValue(
  field: StepResultValue,
  locale: string,
  labels: CalculatorLabels,
) {
  switch (field.type) {
    case "text":
      return (
        formatCalculatorLabel(labels, `history.value.${field.id}.${field.value}`) ?? field.value
      );
    case "number":
      return new Intl.NumberFormat(locale).format(field.value);
    case "percentage":
      return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 }).format(
        field.value / 100,
      );
    case "currency":
      return new Intl.NumberFormat(locale, {
        style: "currency",
        currency: field.currency,
        maximumFractionDigits: field.maximumFractionDigits,
      }).format(field.value);
  }
}
