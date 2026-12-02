import type { BenchmarkTask } from "@t45/contracts/models/Benchmark";

export const examples: ReadonlyArray<BenchmarkTask> = [
  {
    id: "unit-price",
    title: "Calculate a unit price",
    cases: [
      {
        id: "unit-price-division",
        title: "Three items for 15.75",
        input:
          "A pack of three identical items costs 15.75 EUR. Return only the price per item as a decimal with two decimal places.",
        checks: [{ _tag: "answer", label: "Unit price", expected: "5.25" }],
      },
    ],
  },
  {
    id: "review-a-average",
    title: "Review an average function",
    cases: [
      {
        id: "empty-average",
        title: "Review the average calculation",
        input:
          "Review this function. Describe the functional issue and one useful property.\n\nfunction average(values: number[]) { return values.reduce((sum, value) => sum + value, 0) / values.length; }",
        checks: [],
      },
    ],
    rubric: {
      criteria: [
        {
          id: "empty-array",
          instruction:
            "Identifies that an empty array produces NaN because the sum and length are both zero.",
        },
        {
          id: "initial",
          instruction:
            "Recognizes that passing an initial value to reduce prevents it from throwing on an empty array.",
        },
        {
          id: "no-mutation",
          instruction: "Avoids claiming that the implementation mutates the input array.",
        },
      ],
      samples: [
        {
          id: "average-complete",
          title: "Complete review",
          input:
            "Review function average(values: number[]) { return values.reduce((sum, value) => sum + value, 0) / values.length; }",
          answer:
            "The seed of zero lets reduce finish even with no values. Then the division is 0/0, so an empty array returns NaN.",
          labels: { "empty-array": true, initial: true, "no-mutation": true },
        },
        {
          id: "average-incorrect",
          title: "Misidentifies the problem",
          input:
            "Review function average(values: number[]) { return values.reduce((sum, value) => sum + value, 0) / values.length; }",
          answer: "This mutates the array. Reduce throws on an empty array.",
          labels: { "empty-array": false, initial: false, "no-mutation": false },
        },
      ],
    },
  },
];
