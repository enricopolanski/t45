import { useTranslation } from "~/i18n/locale";
import { ACCESS_TOKENS, canEditRecords, type Collection } from "@t45/contracts/models/Collection";
import { defaultValues } from "@t45/contracts/models/Field";
import { resolveRecordDisplay } from "@t45/contracts/models/Layout";
import { permissionsOf } from "@t45/contracts/models/Permission";
import type { CollectionRecordView } from "@t45/contracts/resources/Collections";
import { Link, Navigate, useNavigate } from "@tanstack/react-router";
import { PlusIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { describeFailure } from "../../lib/failures";
import { api } from "../../rpc/api";
import { useSession } from "../../state/session";
import { Button } from "../ui/button";
import { ErrorText } from "../ui/error-text";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { Tabs, TabsList, TabsTab } from "../ui/tabs";
import { WorkFrame } from "../work/WorkFrame";
import { AccessTokenForm } from "./AccessTokenForm";
import { RecordCards } from "./RecordDisplay";
import { RecordCount, RecordFilterBar, RecordPager, useRecordSearch } from "./RecordSearch";
import { RecordDialog, RecordTable } from "./Records";

/**
 * A collection's records as a table or cards: found by their words and filters, counted, shown
 * `page` by page, opened on their own page, and added. A new search starts on the first page.
 */
export function CollectionPage({
  collectionId,
  page,
  onPage,
  isInSettings = false,
}: {
  readonly collectionId: string;
  readonly page: number;
  readonly onPage: (page: number) => void;
  readonly isInSettings?: boolean;
}) {
  const t = useTranslation();
  const viewer = useSession();
  const isAdmin = viewer?.role === "admin";
  const navigate = useNavigate();
  const [collection, setCollection] = useState<Collection | null>(null);
  const { text, filters, found, filterChoices, refresh, ...search } = useRecordSearch(
    collection,
    page,
  );
  const setText = (next: string) => {
    search.setText(next);
    onPage(1);
  };
  const setFilters = (next: typeof filters) => {
    search.setFilters(next);
    onPage(1);
  };
  const [failure, setError] = useState<string | null>(null);
  const error = failure ?? search.error;
  const [isReordering, setIsReordering] = useState(false);
  const [isSavingOrder, setIsSavingOrder] = useState(false);
  const [isAdding, setIsAdding] = useState(false);
  const [view, setView] = useState<"table" | "cards" | null>(null);

  useEffect(() => {
    let current = true;
    void api("collections.get", { collectionId }).then(
      (loaded) => current && setCollection(loaded),
      (cause: unknown) => current && setError(describeFailure(cause)),
    );
    return () => {
      current = false;
    };
  }, [collectionId]);

  const reorderColumns = (columnOrder: ReadonlyArray<string>) => {
    setIsSavingOrder(true);
    setError(null);
    void api("collections.reorderColumns", { collectionId, columnOrder }).then(
      (saved) => {
        setCollection(saved);
        setIsSavingOrder(false);
      },
      (cause: unknown) => {
        setError(describeFailure(cause));
        setIsSavingOrder(false);
      },
    );
  };

  if (collection === null)
    return (
      <WorkFrame title={t("Collection")}>
        <p role={error === null ? undefined : "alert"} className="text-sm text-muted-foreground">
          {error ?? t("Loading…")}
        </p>
      </WorkFrame>
    );
  if (collection.extension !== undefined)
    return (
      <Navigate
        replace
        to={isInSettings ? "/settings/collections/$collectionId" : "/collections/$collectionId"}
        params={{ collectionId: collection.extension.parentCollectionId }}
      />
    );
  const shownView = view ?? resolveRecordDisplay(collection).defaultView;
  const canEdit =
    viewer !== null &&
    canEditRecords({ id: viewer.userId, permissions: permissionsOf(viewer.role) }, collection);
  const openRecord = (record: CollectionRecordView) =>
    void navigate({
      to: isInSettings
        ? "/settings/collections/$collectionId/records/$recordKey"
        : "/collections/$collectionId/records/$recordKey",
      params: { collectionId, recordKey: record.key },
    });
  return (
    <WorkFrame
      title={collection.title}
      width="full"
      actions={
        <>
          {isAdmin ? (
            <Button
              size="sm"
              variant="outline"
              render={
                <Link to="/settings/collections/$collectionId/edit" params={{ collectionId }} />
              }
            >
              {t("Edit collection")}
            </Button>
          ) : null}
          {canEdit ? (
            <Button size="sm" onClick={() => setIsAdding(true)}>
              <PlusIcon />
              {t("New record")}
            </Button>
          ) : null}
        </>
      }
    >
      <div className="flex items-center gap-4">
        <Input
          type="search"
          aria-label={t("Search records")}
          placeholder={t("Search records")}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        <Tabs
          value={shownView}
          onValueChange={(next) => setView(next === "cards" ? "cards" : "table")}
        >
          <TabsList aria-label={t("Show records as")}>
            <TabsTab value="table">{t("Table")}</TabsTab>
            <TabsTab value="cards">{t("Grid")}</TabsTab>
          </TabsList>
        </Tabs>
        {/* A layout's columns replace the column order, so it reorders only without them. */}
        {isAdmin && shownView === "table" && collection.layout?.table?.columns === undefined ? (
          <label className="flex shrink-0 items-center gap-2 text-sm">
            <Switch size="sm" checked={isReordering} onCheckedChange={setIsReordering} />
            {t("Reorder")}
          </label>
        ) : null}
      </div>
      {canEdit && collectionId === ACCESS_TOKENS.collectionId ? (
        <AccessTokenForm actorId={viewer.userId} onCreated={refresh} />
      ) : null}
      <RecordFilterBar
        collection={collection}
        filters={filters}
        filterChoices={filterChoices}
        onChange={setFilters}
      />
      {error && <ErrorText text={error} />}
      {found === null ? null : found.totalCount === 0 ? (
        <p className="text-sm text-muted-foreground">{t("No records yet.")}</p>
      ) : found.matchCount === 0 ? (
        <p className="text-sm text-muted-foreground">{t("No record matches.")}</p>
      ) : (
        <RecordCount matchCount={found.matchCount} totalCount={found.totalCount} />
      )}
      {found !== null && found.records.length > 0 && shownView === "cards" ? (
        <RecordCards
          label={t("Records")}
          collection={collection}
          records={found.records}
          onOpen={openRecord}
        />
      ) : null}
      {found !== null && (found.records.length > 0 || isReordering) && shownView === "table" ? (
        <RecordTable
          label={t("Records")}
          collection={collection}
          records={found.records}
          onOpen={openRecord}
          reorder={
            isAdmin && isReordering
              ? { disabled: isSavingOrder, onChange: reorderColumns }
              : undefined
          }
        />
      ) : null}
      {found === null ? null : (
        <RecordPager page={page} matchCount={found.matchCount} onPage={onPage} />
      )}
      {isAdding && canEdit ? (
        <RecordDialog
          collection={collection}
          record={{ values: defaultValues(collection.fields), files: [] }}
          onClose={() => setIsAdding(false)}
          onSaved={() => {
            setIsAdding(false);
            refresh();
          }}
        />
      ) : null}
    </WorkFrame>
  );
}
