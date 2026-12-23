import { createFileRoute } from "@tanstack/react-router";

import { CollectionEditor } from "../components/collections/CollectionEditor";
import { requireAdmin } from "../http/auth";

export const Route = createFileRoute("/settings_/collections/new")({
  validateSearch: (search): { dataType?: string } =>
    typeof search.dataType === "string" ? { dataType: search.dataType } : {},
  beforeLoad: requireAdmin,
  component: NewCollection,
});

function NewCollection() {
  const { dataType } = Route.useSearch();
  return <CollectionEditor collectionId={null} {...(dataType && { dataTypeName: dataType })} />;
}
