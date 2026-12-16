import {
  KANBANOS_AGENT_PROVIDER,
  KANBANOS_COMMAND_AGENT_SOURCES,
  type KanbanOSProvider,
  type CommandAgentSource,
} from "@kanbanos/shared";

export const COMMAND_AGENT_SOURCES = [
  ...KANBANOS_COMMAND_AGENT_SOURCES,
] as const satisfies readonly CommandAgentSource[];

export const COMMAND_AGENT_SOURCE_META: Record<
  CommandAgentSource,
  {
    labelId: string;
    provider: KanbanOSProvider;
    pathHint: string;
  }
> = {
  kanbanosAgent: {
    labelId: "settings.commands.source.kanbanosAgent",
    pathHint: "~/.kanbanos/commands",
    provider: KANBANOS_AGENT_PROVIDER,
  },
};
