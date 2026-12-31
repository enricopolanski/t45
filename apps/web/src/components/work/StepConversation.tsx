import { useLocale, useTranslation } from "~/i18n/locale";
import type { StepView } from "@t45/contracts/resources/Workflows";
import { useRef } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useSubmit } from "../../hooks/useSubmit";
import { useApiQuery } from "../../state/rpc";
import { stepAutomationList } from "../../state/agents";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { MarkdownText } from "../markdown/MarkdownText";
import { Textarea } from "../ui/textarea";
import { useWorkDirectory } from "./useWorkDirectory";
import { actorName } from "./workLogic";

/**
 * The step's comments, open also once it is done: a failed agent's reason is a comment too. A comment that mentions an
 * automation the project runs on mention, as `@` and its title, starts it.
 */
export function StepComments({
  view,
  busy,
  onComment,
}: {
  readonly view: StepView;
  readonly busy: boolean;
  readonly onComment: (body: string) => Promise<boolean>;
}) {
  const t = useTranslation();
  const directory = useWorkDirectory();
  const now = useNowMinute();
  const locale = useLocale();
  const titles = useApiQuery(stepAutomationList);
  const body = useRef<HTMLTextAreaElement>(null);
  const mentionable = view.automations.flatMap((automation) => {
    const title = titles.data?.find(({ id }) => id === automation.id)?.title;
    const isMentionable = automation.kind === "agent" && automation.isMentionable;
    return isMentionable && title !== undefined ? [title] : [];
  });
  const mention = (title: string) => {
    const input = body.current;
    if (input === null) return;
    input.setRangeText(`@${title} `, input.selectionStart, input.selectionEnd, "end");
    input.focus();
  };
  const { pending, onSubmit } = useSubmit(async (fields, form) => {
    if (await onComment(String(fields.get("body")).trim())) form.reset();
  });
  return (
    <section aria-label={t("Comments")} className="flex flex-col gap-2.5">
      <h2 className="text-sm font-semibold">{t("Comments")}</h2>
      {view.comments.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("No comments yet.")}</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {view.comments.map((comment) => (
            <li key={comment.id} className="card flex flex-col gap-2 px-5 py-4">
              <p className="text-xs text-muted-foreground">
                <span className="font-semibold text-foreground">
                  {actorName(directory, comment.author)}
                </span>
                {" · "}
                {formatRelativeTimeLabel(comment.createdAt, now)}
              </p>
              <MarkdownText
                text={
                  locale === "en" ? comment.body : (comment.translations?.[locale] ?? comment.body)
                }
              />
            </li>
          ))}
        </ul>
      )}
      <form className="flex flex-col items-end gap-2" onSubmit={onSubmit}>
        <Textarea
          ref={body}
          name="body"
          required
          aria-label={t("New comment")}
          placeholder={t("Write a comment (Markdown supported)")}
        />
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          {mentionable.length > 0 ? (
            <p className="me-auto flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              {t("Ask in your comment:")}
              {mentionable.map((title) => (
                <Button
                  key={title}
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => mention(title)}
                >
                  @{title}
                </Button>
              ))}
            </p>
          ) : null}
          <Button type="submit" size="sm" variant="outline" disabled={busy || pending}>
            {t("Comment")}
          </Button>
        </div>
      </form>
    </section>
  );
}
