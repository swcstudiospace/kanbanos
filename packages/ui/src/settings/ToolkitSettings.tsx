import { useCallback, useEffect, useState } from "react";
import {
  KANBANOS_TOOLKIT_TOOL_IDS,
  type KanbanOSSteeringSender,
  type KanbanOSSwarmHealth,
  type KanbanOSToolkitSnapshot,
  type KanbanOSToolkitToolEntry,
  type KanbanOSToolkitToolId,
} from "@kanbanos/shared";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

// 工具名是产品专名，不走 i18n。
const TOOL_LABELS: Record<KanbanOSToolkitToolId, string> = {
  core: "Core",
  ultrathink: "Ultrathink",
  substrate: "Substrate",
  swarm: "Swarm",
  realm: "Realm",
};

/** 启动中的工具在探测结束前会变状态；按此间隔重读，直到没有 starting。 */
const STARTING_POLL_MS = 2000;
/** Host 偏好重放使用的来源；其它来源（env/flag）关闭的工具不能在这里打开。 */
const HOST_PREFERENCES_SOURCE = "host:preferences";

type Intl = ReturnType<typeof useKanbanOSIntl>["intl"];

const SWARM_HEALTH_MESSAGE_IDS: Record<KanbanOSSwarmHealth["status"], string> = {
  down: "settings.toolkit.swarm.down",
  starting: "settings.toolkit.swarm.starting",
  ok: "settings.toolkit.swarm.ok",
  "port-collision": "settings.toolkit.swarm.portCollision",
  draining: "settings.toolkit.swarm.draining",
  stopped: "settings.toolkit.swarm.stopped",
};

function describeSwarmHealth(intl: Intl, health: KanbanOSSwarmHealth): string {
  const parts = [intl.formatMessage({ id: SWARM_HEALTH_MESSAGE_IDS[health.status] })];
  if (health.port !== undefined) {
    parts.push(intl.formatMessage({ id: "settings.toolkit.swarm.port" }, { port: health.port }));
  }
  // 没有监管端口的装配（web server、远端）与找不到检出时名册为空，显示「0 个代理」是错的。
  if (health.roster.length > 0 || health.quarantined.length > 0) {
    parts.push(
      intl.formatMessage({ id: "settings.toolkit.swarm.agents" }, { count: health.roster.length }),
    );
  }
  if (health.quarantined.length > 0) {
    parts.push(
      intl.formatMessage(
        { id: "settings.toolkit.swarm.quarantined" },
        { count: health.quarantined.length },
      ),
    );
  }
  return parts.join(" · ");
}

function describeStatus(intl: Intl, entry: KanbanOSToolkitToolEntry | undefined): string {
  if (!entry) return intl.formatMessage({ id: "settings.toolkit.state.loading" });
  const { status } = entry;
  switch (status.state) {
    case "ready":
      return intl.formatMessage({ id: "settings.toolkit.state.ready" });
    case "idle":
    case "starting":
      return intl.formatMessage({ id: "settings.toolkit.state.starting" });
    case "disabled":
      return status.source === HOST_PREFERENCES_SOURCE
        ? intl.formatMessage({ id: "settings.toolkit.state.disabled" })
        : intl.formatMessage(
            { id: "settings.toolkit.state.disabledBy" },
            { source: status.source },
          );
    case "unavailable":
      if (status.reason === "credentials-missing") {
        return intl.formatMessage({ id: "settings.toolkit.state.credentialsMissing" });
      }
      if (status.reason === "platform-unsupported") {
        return intl.formatMessage({ id: "settings.toolkit.state.platformUnsupported" });
      }
      if (status.reason === "not-bundled") {
        return intl.formatMessage({ id: "settings.toolkit.state.notBundled" });
      }
      if (status.reason === "missing-prerequisite" && status.prerequisite) {
        return intl.formatMessage(
          { id: "settings.toolkit.state.needsPrerequisite" },
          { prerequisite: status.prerequisite },
        );
      }
      return intl.formatMessage({ id: "settings.toolkit.state.unavailable" });
    case "failed":
      return intl.formatMessage({ id: "settings.toolkit.state.failed" }, { reason: status.reason });
  }
}

/** 五个内置工具的状态与开关；开关只写设置，Host 把设置重放到每个 CLI（toolkit/toggle）。 */
export function ToolkitSettings() {
  const { intl } = useKanbanOSIntl();
  const services = useBaseWorkspaceServices();
  const { kanbanosAgentService } = services;
  const { settings, loading, update } = useSettings({ services });
  const [snapshot, setSnapshot] = useState<KanbanOSToolkitSnapshot | undefined>();
  const [swarmHealth, setSwarmHealth] = useState<KanbanOSSwarmHealth | undefined>();
  const [saving, setSaving] = useState(false);

  const refresh = useCallback(async () => {
    // 两个读取独立失败：健康查询出错不能连带清掉工具状态。
    await Promise.all([
      kanbanosAgentService
        .getToolkitSnapshot()
        .then(setSnapshot)
        .catch((error: unknown) => {
          logger.warn("[settings] 读取内置工具状态失败", { error: String(error) });
        }),
      kanbanosAgentService
        .getSwarmHealth()
        .then((health) =>
          setSwarmHealth((prev) =>
            prev !== undefined && health.generation < prev.generation ? prev : health,
          ),
        )
        .catch((error: unknown) => {
          setSwarmHealth(undefined);
          logger.warn("[settings] 读取 Swarm 健康状态失败", { error: String(error) });
        }),
    ]);
  }, [kanbanosAgentService]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const anyStarting =
    swarmHealth?.status === "starting" ||
    swarmHealth?.status === "draining" ||
    (snapshot !== undefined &&
      KANBANOS_TOOLKIT_TOOL_IDS.some((id) => {
        const state = snapshot.tools[id].status.state;
        return state === "starting" || state === "idle";
      }));
  useEffect(() => {
    if (!anyStarting) return undefined;
    const timer = setTimeout(() => void refresh(), STARTING_POLL_MS);
    return () => clearTimeout(timer);
  }, [anyStarting, snapshot, swarmHealth, refresh]);

  const disabledTools = settings?.toolkitDisabledTools ?? [];
  const save = async (tool: KanbanOSToolkitToolId, enabled: boolean) => {
    const next = enabled
      ? disabledTools.filter((id) => id !== tool)
      : [...new Set([...disabledTools, tool])];
    setSaving(true);
    try {
      await update({ toolkitDisabledTools: next });
      await refresh();
    } catch (error) {
      logger.warn("[settings] 保存内置工具开关失败", { error: String(error) });
      toast(intl.formatMessage({ id: "settings.toolkit.saveError" }));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      {KANBANOS_TOOLKIT_TOOL_IDS.map((tool) => {
        const entry = snapshot?.tools[tool];
        const status = entry?.status;
        const turnedOffElsewhere =
          status?.state === "disabled" && status.source !== HOST_PREFERENCES_SOURCE;
        const checked = status ? status.state !== "disabled" : !disabledTools.includes(tool);
        return (
          <SettingsRow
            key={tool}
            controlLayout="wide"
            label={TOOL_LABELS[tool]}
            description={
              tool === "swarm" && swarmHealth && status?.state !== "disabled"
                ? `${describeStatus(intl, entry)} · ${describeSwarmHealth(intl, swarmHealth)}`
                : describeStatus(intl, entry)
            }
            control={
              <Switch
                data-testid={`settings-toolkit-${tool}`}
                aria-label={TOOL_LABELS[tool]}
                checked={checked}
                disabled={loading || saving || turnedOffElsewhere || entry?.toggleable === false}
                onCheckedChange={(enabled) => void save(tool, enabled)}
              />
            }
          />
        );
      })}
      <SubstrateTrustedSenders />
    </>
  );
}

interface SessionSenders {
  sessionId: string;
  /** `undefined`：读取 Agent 登记表失败。 */
  senders: KanbanOSSteeringSender[] | undefined;
}

/**
 * 按会话挑选可信 steering 发送方（specs/phoenix-supervision.md §Steering 规则 6）。名单只在 Main
 * 内存里，默认为空即全部拒绝；这里的每次开关对应一次写入。
 */
function SubstrateTrustedSenders() {
  const { intl } = useKanbanOSIntl();
  const { kanbanosAgentService } = useBaseWorkspaceServices();
  const [sessions, setSessions] = useState<SessionSenders[]>([]);
  const [saving, setSaving] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const { sessions: statuses } = await kanbanosAgentService.listSubstrateSteeringSessions();
      setSessions(
        await Promise.all(
          statuses
            .filter((status) => status.state === "attached")
            .map(async ({ sessionId }) => ({
              sessionId,
              senders: await kanbanosAgentService
                .getSubstrateSteeringSenders({ sessionId })
                .then((result) => result.senders)
                .catch((error: unknown) => {
                  logger.warn("[settings] 读取 Agent 登记表失败", { error: String(error) });
                  return undefined;
                }),
            })),
        ),
      );
    } catch (error) {
      logger.warn("[settings] 读取 Substrate 会话失败", { error: String(error) });
    }
  }, [kanbanosAgentService]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const save = async (sessionId: string, agentId: string, trusted: boolean) => {
    setSaving(true);
    try {
      await kanbanosAgentService.setSubstrateTrustedSteeringSender({
        sessionId,
        agentId,
        trusted,
      });
    } catch (error) {
      logger.warn("[settings] 更新可信发送方失败", { error: String(error) });
      toast(
        intl.formatMessage({
          id: String(error).includes("unknown-sender")
            ? "settings.substrate.senders.unknown"
            : "settings.substrate.senders.saveError",
        }),
      );
    } finally {
      await refresh();
      setSaving(false);
    }
  };

  return (
    <>
      <SettingsRow
        controlLayout="wide"
        label={intl.formatMessage({ id: "settings.substrate.senders.title" })}
        description={intl.formatMessage({
          id:
            sessions.length === 0
              ? "settings.substrate.senders.none"
              : "settings.substrate.senders.description",
        })}
        control={
          <Button type="button" variant="ghost" size="sm" onClick={() => void refresh()}>
            {intl.formatMessage({ id: "settings.substrate.senders.refresh" })}
          </Button>
        }
      />
      {sessions.map(({ sessionId, senders }) => {
        const session = intl.formatMessage(
          { id: "settings.substrate.senders.session" },
          { session: sessionId },
        );
        if (!senders || senders.length === 0) {
          return (
            <SettingsRow
              key={sessionId}
              controlLayout="wide"
              label={session}
              description={intl.formatMessage({
                id: senders
                  ? "settings.substrate.senders.empty"
                  : "settings.substrate.senders.loadError",
              })}
              control={null}
            />
          );
        }
        return senders.map((sender) => (
          <SettingsRow
            key={`${sessionId}:${sender.agentId}`}
            controlLayout="wide"
            label={sender.name?.trim() || sender.agentId}
            description={`${session} · ${sender.agentId}`}
            control={
              <Switch
                data-testid="settings-substrate-sender"
                aria-label={`${session} · ${sender.name?.trim() || sender.agentId}`}
                checked={sender.trusted}
                disabled={saving}
                onCheckedChange={(trusted) => void save(sessionId, sender.agentId, trusted)}
              />
            }
          />
        ));
      })}
    </>
  );
}
