import { useTranslation } from "~/i18n/locale";
import type { Role, User } from "@t45/contracts/models/User";
import type { AgentSummary } from "@t45/contracts/resources/Agents";
import { useState, useTransition } from "react";

import { agentActions, useAgents } from "../../state/agents";
import { updateOrganization, useOrganization } from "../../state/organization";
import { useSession } from "../../state/session";
import { ROLE_LABELS, userActions, useUsers } from "../../state/users";
import { AvatarEditor } from "../people/AvatarEditor";
import { Section } from "../Section";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  SettingsEmpty,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";

/** The organization area, for admins: its name and logo. */
export function OrganizationSettings() {
  return (
    <SettingsPageContainer>
      <OrganizationProfile />
    </SettingsPageContainer>
  );
}

/**
 * The people area, for admins: pending requests, and the member roster with role and lifecycle
 * controls. Role changes and deactivation end the member's sessions.
 */
export function PeopleSettings() {
  const t = useTranslation();
  const users = useUsers();
  const activeAgents = useAgents().filter((agent) => agent.status === "active");
  return (
    <SettingsPageContainer>
      <SettingsSection
        title={t("Requests")}
        description={t("Review requests to join your organization.")}
        action={
          users.pending.length === 0 ? null : (
            <span className="text-xs text-muted-foreground">
              {users.pending.length} {t("waiting")}
            </span>
          )
        }
      >
        {users.pending.length === 0 ? (
          <SettingsEmpty>{t("No one is waiting for approval.")}</SettingsEmpty>
        ) : (
          users.pending.map((user) => <UserRow key={user.id} user={user} />)
        )}
      </SettingsSection>
      <SettingsSection title={t("Members")} description={t("Manage member roles and access.")}>
        {users.active.map((user) => (
          <UserRow key={user.id} user={user} />
        ))}
      </SettingsSection>
      {activeAgents.length > 0 ? (
        <SettingsSection title={t("Agents")} description={t("Manage agent roles.")}>
          {activeAgents.map((agent) => (
            <AgentRoleRow key={agent.id} agent={agent} />
          ))}
        </SettingsSection>
      ) : null}
      {users.deactivated.length > 0 ? (
        <SettingsSection
          title={t("Deactivated")}
          description={t("People who no longer have access.")}
        >
          {users.deactivated.map((user) => (
            <UserRow key={user.id} user={user} />
          ))}
        </SettingsSection>
      ) : null}
    </SettingsPageContainer>
  );
}

/** The organization's name and logo, shown in the sidebar, the tab and the splash screen. */
function OrganizationProfile() {
  const t = useTranslation();
  const organization = useOrganization();
  return (
    <Section
      title={t("Organization")}
      description={t("Your organization's name and logo, shown across the app.")}
      card
    >
      <AvatarEditor
        name={organization.name ?? ""}
        avatar={organization.avatar}
        logo
        onSave={(name, avatar) => void updateOrganization({ name, avatar })}
      />
    </Section>
  );
}

function RoleSelect({
  value,
  label,
  disabled,
  onChange,
}: {
  readonly value: Role;
  readonly label: string;
  readonly disabled: boolean;
  readonly onChange: (role: Role) => void;
}) {
  const t = useTranslation();
  return (
    <Select value={value} disabled={disabled} onValueChange={(next) => next && onChange(next)}>
      <SelectTrigger size="sm" aria-label={label}>
        <SelectValue>{(role: Role) => t(ROLE_LABELS[role])}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {Object.entries(ROLE_LABELS).map(([role, text]) => (
          <SelectItem key={role} value={role}>
            {t(text)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function AgentRoleRow({ agent }: { readonly agent: AgentSummary }) {
  const t = useTranslation();
  const [busy, startTransition] = useTransition();
  return (
    <SettingsRow
      title={agent.name}
      control={
        <RoleSelect
          value={agent.role}
          label={t("Role for {0}", agent.name)}
          disabled={busy}
          onChange={(role) => startTransition(() => agentActions.changeRole(agent.id, role))}
        />
      }
    />
  );
}

function UserRow({ user }: { readonly user: User }) {
  const t = useTranslation();
  const isViewer = useSession()?.userId === user.id;
  const [approveAs, setApproveAs] = useState<Role>("member");
  const [busy, startTransition] = useTransition();
  switch (user.state) {
    case "pending":
      return (
        <SettingsRow
          title={user.displayName}
          description={t("{0} · requested access", user.email)}
          control={
            <>
              <RoleSelect
                value={approveAs}
                label={t("Approve {0} as", user.displayName)}
                disabled={busy}
                onChange={setApproveAs}
              />
              <Button
                size="sm"
                disabled={busy}
                onClick={() => startTransition(() => userActions.approve(user.id, approveAs))}
              >
                {t("Approve")}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => startTransition(() => userActions.decline(user.id))}
              >
                {t("Decline")}
              </Button>
            </>
          }
        />
      );
    case "active":
      return (
        <SettingsRow
          title={isViewer ? t("{0} · You", user.displayName) : user.displayName}
          description={user.email}
          control={
            <>
              <RoleSelect
                value={user.role}
                label={t("Role for {0}", user.displayName)}
                disabled={busy}
                onChange={(role) => startTransition(() => userActions.changeRole(user.id, role))}
              />
              <Button
                size="sm"
                variant="destructive-outline"
                disabled={busy}
                onClick={() => startTransition(() => userActions.deactivate(user.id))}
              >
                {t("Deactivate")}
              </Button>
            </>
          }
        />
      );
    case "deactivated":
      return (
        <SettingsRow
          title={user.displayName}
          description={`${user.email} · ${t(ROLE_LABELS[user.role])}`}
          control={
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => startTransition(() => userActions.reactivate(user.id))}
            >
              {t("Reactivate")}
            </Button>
          }
        />
      );
  }
}
