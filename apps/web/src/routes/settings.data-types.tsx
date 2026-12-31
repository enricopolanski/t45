import { createFileRoute } from "@tanstack/react-router";

import { DataTypesSettings } from "../components/settings/DataTypesSettings";

export const Route = createFileRoute("/settings/data-types")({ component: DataTypesSettings });
