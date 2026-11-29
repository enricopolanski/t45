import { useTranslation } from "~/i18n/locale";
import { ACCESS_TOKENS } from "@t45/contracts/models/Collection";
import * as Base64Url from "effect/encoding/Base64Url";
import { useState, useTransition } from "react";

import { api } from "../../rpc/api";
import { toastFailure } from "../../state/query";
import { CopyButton } from "../CopyButton";
import { Button } from "../ui/button";

/** A new access token acting as `actorId`, shown once: its record keeps only the token's SHA-256. */
export function AccessTokenForm({
  actorId,
  onCreated,
}: {
  readonly actorId: string;
  readonly onCreated: () => void;
}) {
  const t = useTranslation();
  const [token, setToken] = useState<string | null>(null);
  const [isBusy, startTransition] = useTransition();
  const create = () =>
    startTransition(async () => {
      try {
        const created = Base64Url.encode(crypto.getRandomValues(new Uint8Array(32)));
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(created));
        await api("collections.saveRecord", {
          collectionId: ACCESS_TOKENS.collectionId,
          values: {
            [ACCESS_TOKENS.actorIdFieldId]: actorId,
            [ACCESS_TOKENS.tokenHashFieldId]: Base64Url.encode(new Uint8Array(digest)),
          },
        });
        setToken(created);
        onCreated();
      } catch (cause) {
        toastFailure(t("Couldn't create an access token"), cause);
      }
    });
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <Button size="sm" disabled={isBusy} onClick={create}>
        {t("Create access token")}
      </Button>
      {token === null ? null : (
        <>
          {t("Copy it now: it shows only once.")}
          <code className="font-mono break-all">{token}</code>
          <CopyButton text={token} label={t("Copy access token")} />
        </>
      )}
    </div>
  );
}
