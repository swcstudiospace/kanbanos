import {
  DEFAULT_FEEDBACK_TICKET_FRAMEWORK,
  type KanbanOSProvider,
  type FeedbackTicketFramework,
} from "@kanbanos/shared";

export function inferFeedbackFrameworkFromAgentProvider(
  _provider: KanbanOSProvider | null | undefined,
): FeedbackTicketFramework {
  return DEFAULT_FEEDBACK_TICKET_FRAMEWORK;
}
