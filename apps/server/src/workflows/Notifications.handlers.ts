import { Authorization } from "@t45/contracts/auth/Authorization";
import { Notifications } from "@t45/contracts/resources/Notifications";
import * as Effect from "effect/Effect";

import { CurrentUser } from "../auth/Authorization.ts";
import { NotificationRepository } from "./NotificationRepository.ts";
import { WorkflowService } from "./WorkflowService.ts";

export const layer = Notifications.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const workflows = yield* WorkflowService;
    const notifications = yield* NotificationRepository;
    return Notifications.of({
      "notifications.list": () =>
        Effect.flatMap(CurrentUser, ({ id }) => workflows.listNotifications(id)),
      "notifications.markRead": ({ notificationId }) =>
        Effect.flatMap(CurrentUser, ({ id }) => workflows.markNotificationRead(id, notificationId)),
      "notifications.remove": ({ notificationId }) =>
        Effect.flatMap(CurrentUser, ({ id }) => notifications.remove(notificationId, id)),
    });
  }),
);
