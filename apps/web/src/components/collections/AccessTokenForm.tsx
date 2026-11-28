import { useTranslation } from "~/i18n/locale";
import { ACCESS_TOKENS } from "@t45/contracts/models/Collection";
import * as Base64Url from "effect/encoding/Base64Url";
import { KeyRoundIcon } from "lucide-react";
import { useState, useTransition } from "react";

import { api } from "../../rpc/api";
import { toastFailure } from "../../state/query";
import { CopyButton } from "../CopyButton";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

/** A new access token acting as `actorId`, shown once: its record keeps only the token's SHA-256. */
export function AccessTokenForm({
  actorId,
  onCreated,
}: {
  readonly actorId: string;
  readonly onCreated: () => void;
}) {
  const t = useTranslation();
  const [name, setName] = useState("");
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
            [ACCESS_TOKENS.nameFieldId]: name.trim(),
            [ACCESS_TOKENS.actorIdFieldId]: actorId,
            [ACCESS_TOKENS.tokenHashFieldId]: Base64Url.encode(new Uint8Array(digest)),
          },
        });
        setToken(created);
        setName("");
        onCreated();
      } catch (cause) {
        toastFailure(t("Couldn't create an access token"), cause);
      }
    });
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        create();
      }}
    >
      <div className="flex items-center gap-2">
        <Input
          aria-label={t("Name")}
          placeholder={t("Such as Claude Code on my laptop")}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <Button type="submit" size="sm" disabled={isBusy || name.trim() === ""}>
          <KeyRoundIcon />
          {t("Create access token")}
        </Button>
      </div>
      {token === null ? null : (
        <p className="flex items-center gap-1 text-sm">
          {t("Copy it now: it shows only once.")}
          <code className="font-mono break-all">{token}</code>
          <CopyButton text={token} label={t("Copy access token")} />
        </p>
      )}
    </form>
  );
}
