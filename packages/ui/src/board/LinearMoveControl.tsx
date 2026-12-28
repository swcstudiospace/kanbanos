import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  LINEAR_COLUMN_STATE,
  normalizeLinearColumnStateOverrides,
  planLinearColumnMove,
  planNotionColumnMove,
  type BoardColumnId,
  type KanbanOSTaskMeta,
  type LinearColumnStateOverrides,
} from "@kanbanos/shared";
import { Button } from "@/components/ui/button.js";
import { useCredentials } from "@/hooks/useCredentials.js";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";
import { COLUMN_LABEL_ID } from "@/board/columnLabels.js";
import { attemptTaskIssueMove } from "@/board/notionIssueMove.js";
import {
  hasInvalidDraftOverrides,
  hasInvalidUneditedSeedOverrides,
  initialTrustedOverrides,
  invalidUneditedSeedColumns,
  persistedOverridesAfterSave,
  persistedRetentionBase,
  serializeLinearColumnStateOverrides,
  seededPersistedOverrides,
  shouldSaveMappingOnKey,
  trustedOverridesAfterExternalChange,
  trustedOverridesAfterSave,
  linearStateNameKey,
  untrustedSeededOverride,
} from "@/board/linearMoveTrust.js";
import { linearColumnStateScopeKey } from "@/board/linearColumnStatePreference.js";
import { TRACKER_CREDENTIALS } from "@/board/trackers.js";

// F-37: client-only dialog — layout effect in browser, passive on server.
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

const MOVABLE_COLUMNS: readonly Exclude<BoardColumnId, "unclassified">[] = [
  "backlog",
  "running",
  "blocked",
  "done",
  "failed",
];

/**
 * 看板列移动意图：把任务关联的 Linear Issue / Notion 页面移到目标列对应的状态。
 * 非法移动（无关联、列无映射、跟踪器没有对应状态）不写任何东西并显示原因。
 * 自定义状态名映射只作用于 Linear。
 */
export function LinearMoveControl({
  task,
  onMoved,
  columnStateOverrides,
  invalidColumnStateOverrides,
  onSaveColumnStateOverrides,
}: {
  task: KanbanOSTaskMeta;
  onMoved: () => void;
  columnStateOverrides?: LinearColumnStateOverrides;
  // Raw persisted JSON values (unknown): invalid seeds may be non-strings
  // (42, objects) retained only for invalidity/column-name checks — never
  // display them as strings.
  invalidColumnStateOverrides?: Readonly<Record<string, unknown>>;
  onSaveColumnStateOverrides?: (overrides: LinearColumnStateOverrides) => boolean;
}) {
  const { intl } = useKanbanOSIntl();
  const { load } = useCredentials();
  const [column, setColumn] = useState<BoardColumnId>("done");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; messageId: string } | null>(null);
  const [mappingDraft, setMappingDraft] = useState<Readonly<Record<string, string>>>(() => ({
    ...normalizeLinearColumnStateOverrides(columnStateOverrides ?? {}),
  }));
  const [mappingSaved, setMappingSaved] = useState(false);
  const [mappingSaveFailed, setMappingSaveFailed] = useState(false);
  // 草稿按任务+workspace 定键；serialized 比较避免父组件换新对象引用就冲掉未保存输入。
  const scopeKey = `${task.taskId}\0${linearColumnStateScopeKey(task.workspacePath, task.workspaceIdentity)}`;
  const serializedProp = serializeLinearColumnStateOverrides(columnStateOverrides);
  // 单一渲染期 adjustment 同时处理换 scope 与外部 prop 变化（F-9）：不再有
  // useEffect+ref 双通道同步，saveMapping 也不预写 ref 压制父组件回声。
  // 落盘值挂载不采信为 trusted：仅展示为未信任种子，须本会话编辑+保存后才执行。
  const [dirty, setDirty] = useState(false);
  // Synchronous dirty mirror for the render-phase adjustment: event
  // handlers update it before the state batch flushes, so a same-commit
  // dirty+external change reads the handler's value instead of the
  // render closure's (which can lag the queued setDirty). Committed
  // layout effect below re-syncs it from state after every commit.
  const dirtyRef = useRef(false);
  const [editedColumns, setEditedColumns] = useState<ReadonlySet<string>>(new Set());
  const [trustedOverrides, setTrustedOverrides] = useState<LinearColumnStateOverrides>(() =>
    initialTrustedOverrides(columnStateOverrides),
  );
  // F-27: persisted seed for draft display/save-retention only, never execution.
  const [persistedSeedOverrides, setPersistedSeedOverrides] = useState<LinearColumnStateOverrides>(
    () => seededPersistedOverrides(columnStateOverrides),
  );
  // 本会话 saveMapping 落盘值的序列化：父组件回声与之相同即自家保存（信任
  // 已由 saveMapping 确立，无需再采纳）；不同则为真正的外部变化（或父组件
  // 规范化出不同值）：草稿干净时 trusted 与草稿种子一并采纳外部值（否则无编辑
  // 保存会丢弃输入框里显示的外部映射，F-3），草稿 dirty 时保留本会话 trusted（F-9/F-17）。
  const [ownSavedSerialized, setOwnSavedSerialized] = useState<string | null>(null);
  // F-21: synchronous mirror of ownSavedSerialized, set in the event handler
  // BEFORE onSave runs. A parent/storage echo flushed synchronously during
  // onSave therefore sees the marker in the render-phase adjustment instead
  // of treating the own-save echo as an external change (which reseeded a
  // clean draft, adopted external trust, and cleared the marker).
  const ownSavedSerializedRef = useRef<string | null>(null);
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  const [prevSerializedProp, setPrevSerializedProp] = useState(serializedProp);
  // Generation guard for move() (F-5): each started move and each scope
  // change/unmount bumps this; a move settling with a stale generation must
  // not touch feedback/busy or fire onMoved on the reused instance.
  const moveGenerationRef = useRef(0);
  // F-4: mounted guard for the refresh path — after a genuine unmount,
  // latestOnMovedRef/captured callbacks must not fire (setState-after-unmount
  // via the parent retry). Scope reuse stays mounted and still refreshes.
  const isMountedRef = useRef(true);
  // F-26: scope of the in-flight move, so a late layout-effect bump for a
  // scope change that already committed before the move started does not
  // cancel a legitimate new-scope move.
  const activeMoveScopeRef = useRef<string | null>(null);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      moveGenerationRef.current += 1;
    };
  }, []);
  // F-21: scope-change invalidation must be synchronous with the commit —
  // a layout effect runs during commit, before paint and before any user
  // event can start a move on the new scope, and only for committed renders
  // (no render-phase ref mutation, so a discarded/replayed render cannot
  // spuriously invalidate an in-flight move). The previous passive effect
  // left a window where the new scope was already interactive: a move
  // started there could be discarded by the late bump, or an old-scope move
  // settling in that window could apply feedback/onMoved to the new scope.
  // F-23: guard by the last committed scope so mount (and StrictMode's
  // double-invoked layout effects) does not spuriously bump the generation
  // or clear the marker; only a genuine committed scope change does. The
  // render-phase scope branch below clears the ref synchronously with the
  // state reset in the same commit, so ref/state invalidation cannot diverge
  // when a scope change and a prop change land together.
  const committedScopeKeyRef = useRef(scopeKey);
  const committedSerializedPropRef = useRef(serializedProp);
  // F-22: committed snapshot of every input the displayed plan depends on
  // (scope, column, linked issues, executed trust). move() snapshots these
  // at start and isCancelled compares against this ref, so a mid-flight
  // external prop/save change to trust (or a same-scope linkedIssues
  // replacement) cancels before further writes instead of landing writes
  // for a target the current render no longer shows.
  const taskLinkKey = JSON.stringify(
    (task.linkedIssues ?? []).map((ref) => [ref.source, ref.id, ref.identifier ?? ""]),
  );
  const trustedSerialized = serializeLinearColumnStateOverrides(trustedOverrides);
  type MoveInputsSnapshot = {
    scopeKey: string;
    column: BoardColumnId;
    taskLinkKey: string;
    trustedSerialized: string;
    dirty: boolean;
  };
  const committedMoveInputsRef = useRef<MoveInputsSnapshot | null>(null);
  const activeMoveInputsRef = useRef<MoveInputsSnapshot | null>(null);
  // In-flight owner generation, cleared only by that move's finally. Unlike
  // activeMoveScopeRef it survives a scope-change layout effect, so a new
  // scope can neither start a concurrent move nor overwrite the old move's
  // refs while it is still settling; busy likewise stays set across scope.
  const inFlightMoveGenerationRef = useRef<number | null>(null);
  // F-1: latest onMoved (current scope's callback), refreshed each commit.
  const latestOnMovedRef = useRef(onMoved);
  useIsomorphicLayoutEffect(() => {
    latestOnMovedRef.current = onMoved;
  }, [onMoved]);
  useIsomorphicLayoutEffect(() => {
    committedMoveInputsRef.current = { scopeKey, column, taskLinkKey, trustedSerialized, dirty };
  }, [scopeKey, column, taskLinkKey, trustedSerialized, dirty]);
  useIsomorphicLayoutEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);
  // F-25: ALL ref invalidation lives here in the committed layout effect.
  // The render-phase branches below must not write refs: a discarded render
  // rolls back state but not ref mutations, so render-phase writes would
  // diverge ref/state. Layout effects run only for committed renders.
  useIsomorphicLayoutEffect(() => {
    if (committedScopeKeyRef.current !== scopeKey) {
      committedScopeKeyRef.current = scopeKey;
      committedSerializedPropRef.current = serializedProp;
      // F-1: clear the dirty mirror in this committed scope effect (which
      // runs after the dirty-sync effect above), so a stale dirty=true
      // sync from the old scope cannot survive the queued setDirty(false)
      // and preserve the old scope's trust/retention on the next
      // external prop change under keyless reuse.
      dirtyRef.current = false;
      // F-26: only bump when the in-flight move (if any) belongs to the OLD
      // scope; a move already started under the new scope stays valid.
      if (activeMoveScopeRef.current !== scopeKey) {
        moveGenerationRef.current += 1;
        activeMoveScopeRef.current = null;
        activeMoveInputsRef.current = null;
      }
      ownSavedSerializedRef.current = null;
      return;
    }
    if (committedSerializedPropRef.current !== serializedProp) {
      committedSerializedPropRef.current = serializedProp;
      if (serializedProp !== ownSavedSerializedRef.current) {
        ownSavedSerializedRef.current = null;
      }
    }
  }, [scopeKey, serializedProp]);
  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey);
    setPrevSerializedProp(serializedProp);
    setOwnSavedSerialized(null);
    setTrustedOverrides(initialTrustedOverrides(columnStateOverrides));
    setPersistedSeedOverrides(seededPersistedOverrides(columnStateOverrides));
    setEditedColumns(new Set());
    // No render-phase dirtyRef write (F-25 above): a discarded render rolls
    // back setDirty but not ref writes, desyncing the mirror. The committed
    // layout-effect re-sync (dirtyRef.current = dirty) runs after this
    // commit before any later external render can read the mirror, and the
    // render-phase re-render queued by setDirty(false) takes this scope
    // branch (prevScopeKey already updated), not the external branch.
    setDirty(false);
    setMappingDraft({ ...normalizeLinearColumnStateOverrides(columnStateOverrides ?? {}) });
    setMappingSaved(false);
    setMappingSaveFailed(false);
    setFeedback(null);
    setColumn("done");
    // Keep busy while a move from the old scope is still in flight: that
    // move's finally clears it, so Move stays disabled on the new scope
    // instead of becoming clickable against a settling stale move.
    if (inFlightMoveGenerationRef.current === null) setBusy(false);
  } else if (prevSerializedProp !== serializedProp) {
    setPrevSerializedProp(serializedProp);
    // F-25: own-save state is primary, but fall back to the synchronous ref
    // mirror (set in saveMapping before onSave) when the state update has
    // not flushed yet in the same batch — otherwise a just-saved trust can
    // be dropped by a synchronous external render. Functional updater
    // receives any queued trust from that same batch.
    const isOwnSave =
      serializedProp === ownSavedSerialized || serializedProp === ownSavedSerializedRef.current;
    // Read dirty from BOTH the closure state and the synchronous mirror:
    // a handler-queued setDirty in the same batch is reflected in
    // dirtyRef, while a discarded queued save can leave the mirror false
    // with state still dirty. Either signal must block the clean reseed
    // (which drops trust and reseeds the draft while the warning and
    // Move gating still read the dirty state).
    const effectiveDirty = dirty || dirtyRef.current;
    if (!isOwnSave) {
      setTrustedOverrides((prev) =>
        trustedOverridesAfterExternalChange({
          scopeChanged: false,
          dirty: effectiveDirty,
          persisted: columnStateOverrides,
          currentTrusted: prev,
        }),
      );
      setOwnSavedSerialized(null);
      // F-25: the ref mirror is cleared in the committed layout effect
      // above, not here in render — a discarded render must not clear it.
      // The layout effect clears it whenever the committed prop differs
      // from the mirror, so a stale mirror cannot survive a commit and
      // misclassify a later genuine external change as an own-save.
      if (!effectiveDirty) {
        setPersistedSeedOverrides(seededPersistedOverrides(columnStateOverrides));
        setEditedColumns(new Set());
        setMappingDraft({ ...normalizeLinearColumnStateOverrides(columnStateOverrides ?? {}) });
        setMappingSaved(false);
        setMappingSaveFailed(false);
      } else {
        // While dirty the draft is preserved and still shows the old
        // value, so the persisted seed must NOT advance to the external
        // value: the seed warning names the seed while claiming it is
        // shown above, and would otherwise name a value the input does
        // not display. Keeping the seed makes the warning name the
        // value actually in the input. Save retention is unaffected —
        // it reads the latest prop directly while dirty.
        setMappingSaved(false);
        setMappingSaveFailed(false);
      }
    }
  }

  const saveMapping = () => {
    // F-22: never change executed trust under an in-flight move (the Save
    // button/inputs are also disabled while busy; this guards Enter paths).
    if (activeMoveScopeRef.current !== null || inFlightMoveGenerationRef.current !== null) {
      // F-1: never silently swallow an Enter/click save while a move is in
      // flight — surface the failure (dirty stays true) until the move settles.
      setMappingSaved(false);
      setMappingSaveFailed(true);
      return;
    }
    if (!onSaveColumnStateOverrides) return;
    // 落盘写「编辑列取草稿值、未编辑列保留已持久化种子/先前可信基底」：
    // 无编辑保存原样保留已存映射、不再误删 workspace 键，保存无关列也不
    // 丢弃其他已持久化列（F-6）。
    // F-22: an invalid-but-intended name is a validation failure, not a
    // clear — do not persist/delete the prior override or claim success.
    // F-22: validate every draft value (not only edited ones — a clean
    // external reseed can seed an invalid name) and any invalid externally
    // seeded value for an unedited column (normalized out of the draft).
    // F-35: only the invalid-seed prop check is live (columnStateOverrides
    // is already normalized, so checking it was dead); hasInvalidDraftOverrides
    // subsumes the edited-only check.
    if (
      hasInvalidDraftOverrides(mappingDraft) ||
      hasInvalidUneditedSeedOverrides(invalidColumnStateOverrides, editedColumns)
    ) {
      setMappingSaved(false);
      setMappingSaveFailed(true);
      return;
    }
    // F-22/F-23: retention base is dirty-aware (latest prop when dirty),
    // never the stale seed as a trusted base.
    const retentionBase = persistedRetentionBase({
      dirty,
      persisted: columnStateOverrides,
      persistedSeed: persistedSeedOverrides,
    });
    const next = persistedOverridesAfterSave(mappingDraft, editedColumns, retentionBase);
    const persisted = normalizeLinearColumnStateOverrides(next);
    const ownSaved = serializeLinearColumnStateOverrides(persisted);
    // F-21: record the own-save marker synchronously BEFORE onSave, so a
    // parent/storage echo flushed during onSave is recognised as own-save.
    ownSavedSerializedRef.current = ownSaved;
    setOwnSavedSerialized(ownSaved);
    if (!onSaveColumnStateOverrides(next)) {
      ownSavedSerializedRef.current = null;
      setOwnSavedSerialized(null);
      setMappingSaved(false);
      setMappingSaveFailed(true);
      return;
    }
    dirtyRef.current = false;
    setDirty(false);
    setEditedColumns(new Set());
    // F-23: execution trust only for columns edited in this session (plus
    // prior trusted base); unedited persisted seeds stay persisted/draft-
    // displayed for retention but are NOT adopted as the executed target
    // by an unrelated/no-edit Save. The seed warning below surfaces this.
    setTrustedOverrides(trustedOverridesAfterSave(persisted, editedColumns, trustedOverrides));
    setPersistedSeedOverrides(persisted);
    setMappingDraft({ ...persisted });
    setMappingSaveFailed(false);
    setMappingSaved(true);
  };

  const notionOnly =
    task.linkedIssues?.some((issue) => issue.source === "linear") !== true &&
    task.linkedIssues?.some((issue) => issue.source === "notion") === true;

  const move = async () => {
    // F-22: an unsaved mapping edit is pending — Move stays disabled until
    // the edit is saved (or the scope/external reseed clears dirty), so the
    // executed target can never diverge behind a draft the user is editing.
    // Never swallow a Move silently. The in-flight ref (not the `busy`
    // state, which can lag a same-tick finally flush) is authoritative:
    // after a cancelled settle frees the ref, an immediate retry proceeds
    // even before setBusy(false) flushes; while a move genuinely owns the
    // ref, surface inFlight (the owner's settle overwrites it with its
    // real outcome). A dirty draft likewise surfaces why Move is refused.
    if (inFlightMoveGenerationRef.current !== null) {
      setFeedback({ ok: false, messageId: "board.move.inFlight" });
      return;
    }
    // Bugfix：移除最后一个 Linear 关联后映射界面已隐藏，残留的 dirty 无法保存，
    // 不能再拦住 Notion 移动（映射本就不作用于 Notion）。
    if (!notionOnly && (dirty || dirtyRef.current)) {
      setFeedback({ ok: false, messageId: "board.move.unsavedMapping" });
      return;
    }
    const generation = ++moveGenerationRef.current;
    const capturedOnMoved = onMoved;
    inFlightMoveGenerationRef.current = generation;
    activeMoveScopeRef.current = scopeKey;
    const moveInputs: MoveInputsSnapshot = {
      scopeKey,
      column,
      taskLinkKey,
      trustedSerialized,
      dirty,
    };
    activeMoveInputsRef.current = moveInputs;
    setBusy(true);
    setFeedback(null);
    let result: Awaited<ReturnType<typeof attemptTaskIssueMove>> | null = null;
    // A throw cannot distinguish pre-dispatch failure from a write that
    // already landed but was never confirmed/returned as partial, so any
    // throw is treated as may-have-written and still refreshes below.
    let mayHaveWritten = false;
    try {
      // 移动只用已保存的映射：未保存的草稿必须先按 Enter 或点「保存映射」确认，
      // 避免半截输入或误触 Enter 就带着未确认的本地覆盖发出真实移动。
      // 用 trustedOverrides state（挂载即已保存映射、本会话保存后即新落盘值），
      // 不用可能还没回流的 prop，这样「刚点保存就移动」也会应用刚存下的映射（F-6/F-8）。
      result = await attemptTaskIssueMove({
        task,
        column,
        columnStateOverrides: trustedOverrides,
        allowColumnStateOverrides: true,
        // F-21: cancellation reaches the mutation itself — once the
        // generation is stale (scope switch/newer move), no further
        // issueUpdate is issued, instead of merely discarding feedback.
        isCancelled: () => {
          if (generation !== moveGenerationRef.current) return true;
          const committed = committedMoveInputsRef.current;
          if (!committed) return false;
          // Compare against this move's own captured inputs, never
          // activeMoveInputsRef (a newer move could overwrite it and make
          // a stale move look uncancelled against the new scope's inputs).
          return (
            committed.scopeKey !== moveInputs.scopeKey ||
            committed.column !== moveInputs.column ||
            committed.taskLinkKey !== moveInputs.taskLinkKey ||
            committed.trustedSerialized !== moveInputs.trustedSerialized ||
            committed.dirty !== moveInputs.dirty
          );
        },
        getToken: (tracker) => load(TRACKER_CREDENTIALS[tracker]),
      });
      // Stale move: no feedback/busy touch on the new scope — but do NOT
      // return here (F-30): if writes already landed (ok/partial), onMoved
      // below must still fire so the board refreshes instead of going stale.
      if (generation === moveGenerationRef.current) {
        // cancelled = zero writes: clear feedback silently and fall
        // through (no early return) so finally settles busy/token for
        // this generation; onMoved below fires only for ok/partial
        // (writes landed), never for cancelled.
        if (result.cancelled) setFeedback(null);
        else setFeedback(result);
      }
    } catch (error) {
      mayHaveWritten = true;
      // attemptTaskIssueMove normally converts failures (including a
      // missing token) into feedback, but never let an unexpected throw —
      // e.g. TrackerNotConfiguredError from a duplicate module instance
      // failing instanceof — escape as an unhandled rejection with no
      // user-visible reason (F-10). Stale/cancelled throws must NOT return
      // here: finally still runs, but the guarded refresh below would be
      // skipped and the board would stay stale if a write already landed.
      if (generation === moveGenerationRef.current) {
        // F-3: cancellation (incl. committed-inputs mismatch) is not a failure.
        const committedNow = committedMoveInputsRef.current;
        const cancelled =
          committedNow !== null &&
          (committedNow.scopeKey !== moveInputs.scopeKey ||
            committedNow.column !== moveInputs.column ||
            committedNow.taskLinkKey !== moveInputs.taskLinkKey ||
            committedNow.trustedSerialized !== moveInputs.trustedSerialized ||
            committedNow.dirty !== moveInputs.dirty);
        if (cancelled) {
          setFeedback(null);
        } else {
          setFeedback({ ok: false, messageId: "board.move.failed" });
        }
      }
    } finally {
      // F-7: only the flight-token owner clears scope/inputs — a stale
      // finally after A→B→A must not clear a new move's refs (scope-string
      // equality alone would match the reused scope).
      if (inFlightMoveGenerationRef.current === generation) {
        inFlightMoveGenerationRef.current = null;
        activeMoveScopeRef.current = null;
        if (activeMoveInputsRef.current === moveInputs) activeMoveInputsRef.current = null;
        setBusy(false);
      } else if (
        generation === moveGenerationRef.current &&
        inFlightMoveGenerationRef.current === null
      ) {
        // Never clear busy while a newer move owns the flight: busy must
        // stay set until that owner clears it in its own finally.
        setBusy(false);
      }
    }
    // F-18/F-21: onMoved (TaskWindow retry) runs outside the move try/catch,
    // guarded separately. A synchronous throw or a rejected promise must be
    // awaited so both are caught here (Promise.resolve(onMoved()) evaluated
    // onMoved inside the try but its catch swallowed failures silently: the
    // issue already moved in Linear, yet the board would keep showing the
    // stale column with no signal). Log and surface a refresh failure; do
    // not claim the move itself failed.
    // F-30: fire onMoved for ok AND partial even when generation went stale
    // mid-move (writes landed; board must refresh). Feedback stays guarded.
    // F-4: genuine unmount (not scope reuse) — never fire the refresh on an
    // unmounted instance; latestOnMovedRef would otherwise invoke a stale
    // parent retry after unmount.
    if ((result?.ok || result?.partial || mayHaveWritten) && isMountedRef.current) {
      try {
        // F-1: never fire stale captured onMoved after scope change; refresh
        // via current scope's latest onMoved when still mounted/reused.
        const refresh =
          committedScopeKeyRef.current === scopeKey ? capturedOnMoved : latestOnMovedRef.current;
        await refresh();
      } catch (error) {
        console.error("LinearMoveControl: board refresh after a successful move failed", error);
        // Only a landed move claims refreshFailed; a throwing attempt
        // already surfaced its own failure feedback in catch above.
        if ((result?.ok || result?.partial) && generation === moveGenerationRef.current) {
          setFeedback({ ok: false, messageId: "board.move.refreshFailed" });
        }
      }
    }
  };

  // Gate mapping controls on the in-flight ref, not lagging `busy` alone:
  // a stale finally must not re-enable Save/inputs while a newer move
  // still owns the flight (saveMapping also rejects synchronously).
  const mappingDisabled = busy || inFlightMoveGenerationRef.current !== null;
  const notionPlan = planNotionColumnMove(column, task.linkedIssues);
  const notionTarget = notionPlan.ok ? (
    <span className="text-xs text-muted-foreground" data-testid="board-notion-move-target">
      {intl.formatMessage(
        { id: "board.move.targetState.notion" },
        { state: notionPlan.targetStates.join(" / ") },
      )}
    </span>
  ) : null;

  return (
    <form
      className="flex flex-wrap items-end gap-2"
      data-testid="board-linear-move"
      onSubmit={(event) => {
        event.preventDefault();
        void move();
      }}
    >
      <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-muted-foreground">
        {intl.formatMessage({ id: "board.move.label" })}
        <select
          value={column}
          disabled={busy}
          onChange={(event) => setColumn(event.target.value as BoardColumnId)}
          className="h-8 rounded-md border border-border bg-surface px-2 text-sm text-foreground"
          data-testid="board-linear-move-column"
        >
          {MOVABLE_COLUMNS.map((option) => (
            <option key={option} value={option}>
              {intl.formatMessage({ id: COLUMN_LABEL_ID[option] })}
            </option>
          ))}
        </select>
      </label>
      <Button type="submit" variant="outline" size="sm" disabled={busy || (dirty && !notionOnly)}>
        {intl.formatMessage({ id: "board.move.button" })}
      </Button>
      {notionTarget}
      {(() => {
        if (notionOnly) return null;
        // F-1: while dirty, preview the post-Save trust (mirrors saveMapping)
        // so fixing the draft updates the displayed target immediately;
        // clean display (and execution) uses trustedOverrides.
        const displayOverrides = dirty
          ? trustedOverridesAfterSave(
              persistedOverridesAfterSave(
                mappingDraft,
                editedColumns,
                persistedRetentionBase({
                  dirty,
                  persisted: columnStateOverrides,
                  persistedSeed: persistedSeedOverrides,
                }),
              ),
              editedColumns,
              trustedOverrides,
            )
          : trustedOverrides;
        const plan = planLinearColumnMove(column, task.linkedIssues ?? [], displayOverrides, {
          allowColumnStateOverrides: true,
        });
        // F-25: surface the rejection reason (e.g. state-conflict/no-linear-link)
        // instead of hiding the target area until after clicking Move.
        if (!plan.ok)
          return (
            <span className="text-xs text-destructive" data-testid="board-linear-move-target">
              {intl.formatMessage({ id: `board.move.illegal.${plan.reason}` })}
            </span>
          );
        // Provenance (F-7): a saved-mapping target must say so (and name the
        // column default it replaces), not just show the state name. The
        // dirty preview is not saved yet, so it never earns the label.
        const savedState =
          !dirty && column in LINEAR_COLUMN_STATE
            ? trustedOverrides[column as keyof LinearColumnStateOverrides]
            : undefined;
        // F-23/F-25: surface a displayed-but-untrusted seed (incl. trust
        // dropped by an external change) instead of silently reverting.
        const untrustedSeed = untrustedSeededOverride(
          persistedSeedOverrides,
          trustedOverrides,
          column,
        );
        // F-1: while dirty, an external persisted change to an unedited
        // column makes the displayed seed stale (the draft is preserved).
        // Keep the seed warning visible naming the shown seed value rather
        // than the new external value the input does not display.
        const seedShownValue = persistedSeedOverrides[column as keyof LinearColumnStateOverrides];
        const externalSeedValue =
          seededPersistedOverrides(columnStateOverrides)[
            column as keyof LinearColumnStateOverrides
          ];
        const staleDirtySeed =
          dirty &&
          !editedColumns.has(column) &&
          seedShownValue !== undefined &&
          externalSeedValue !== undefined &&
          linearStateNameKey(seedShownValue) !== linearStateNameKey(externalSeedValue)
            ? seedShownValue
            : undefined;
        const warningSeedValue = untrustedSeed ?? staleDirtySeed;
        // Executable target is the trusted map (Move is disabled while
        // dirty), never the post-save preview in displayOverrides/plan.
        const executableState =
          trustedOverrides[column as keyof LinearColumnStateOverrides] ??
          LINEAR_COLUMN_STATE[column as keyof typeof LINEAR_COLUMN_STATE];
        return (
          <>
            <span className="text-xs text-muted-foreground" data-testid="board-linear-move-target">
              {savedState !== undefined
                ? intl.formatMessage(
                    { id: "board.move.targetStateSaved" },
                    {
                      state: plan.targetState,
                      defaultState: LINEAR_COLUMN_STATE[column as keyof typeof LINEAR_COLUMN_STATE],
                    },
                  )
                : intl.formatMessage({ id: "board.move.targetState" }, { state: plan.targetState })}
            </span>
            {warningSeedValue !== undefined && (!dirty || !editedColumns.has(column)) ? (
              <span
                role="status"
                className="text-xs text-destructive"
                data-testid="board-linear-move-seed-warning"
              >
                {intl.formatMessage(
                  { id: "board.mapping.seedNotTrusted" },
                  {
                    state: warningSeedValue,
                    // Effective target Move will actually use: the trusted
                    // override when one exists, else the column default
                    // (plan.targetState) — never claim the default when a
                    // trusted override is kept.
                    effectiveState: executableState,
                  },
                )}
              </span>
            ) : null}
          </>
        );
      })()}
      {feedback ? (
        <p
          role={feedback.ok ? "status" : "alert"}
          className={`w-full text-xs ${feedback.ok ? "text-muted-foreground" : "text-destructive"}`}
        >
          {intl.formatMessage({ id: feedback.messageId })}
        </p>
      ) : null}
      {onSaveColumnStateOverrides && !notionOnly ? (
        <div className="flex w-full flex-col gap-1.5" data-testid="board-linear-mapping">
          <span className="text-xs font-medium text-foreground">
            {intl.formatMessage({ id: "board.mapping.title" })}
          </span>
          <span className="text-xs text-muted-foreground">
            {intl.formatMessage({ id: "board.mapping.hint" })}
          </span>
          {(() => {
            // F-34: surface invisible invalid seeds blocking every save.
            const invalidCols = invalidUneditedSeedColumns(
              invalidColumnStateOverrides,
              editedColumns,
            );
            if (invalidCols.length === 0) return null;
            return (
              <span
                role="alert"
                className="text-xs text-destructive"
                data-testid="board-linear-mapping-invalid-seed"
              >
                {intl.formatMessage(
                  { id: "board.mapping.invalidSeed" },
                  {
                    columns: invalidCols
                      .map((c) => intl.formatMessage({ id: COLUMN_LABEL_ID[c as BoardColumnId] }))
                      .join(", "),
                  },
                )}
              </span>
            );
          })()}
          <div className="flex flex-wrap gap-2">
            {MOVABLE_COLUMNS.map((option) => (
              <label
                key={option}
                className="flex min-w-28 flex-1 flex-col gap-1 text-xs text-muted-foreground"
              >
                {intl.formatMessage({ id: COLUMN_LABEL_ID[option] })}
                <input
                  type="text"
                  disabled={mappingDisabled}
                  value={mappingDraft[option] ?? ""}
                  placeholder={LINEAR_COLUMN_STATE[option]}
                  onKeyDown={(event) => {
                    // F-33: ignore held-key repeats (still swallow Enter).
                    if (event.repeat) {
                      if (event.key === "Enter") event.preventDefault();
                      return;
                    }
                    // 输入框内按 Enter 只确认/保存映射，绝不冒泡成表单提交触发移动；
                    // IME 组词中的 Enter 只确认候选，不保存（F-7）。组词 Enter 同样
                    // 必须 preventDefault，否则浏览器会把这次 Enter 变成表单提交、
                    // 直接触发真实移动（F-1）。
                    // 仅真正的 Enter（包括 IME 组词中的 Enter）才拦截；keyCode 229
                    // 也出现在组词期的其他按键上，拦截它会阻断组词输入（F-8）。
                    const isEnterLike = event.key === "Enter";
                    if (
                      !isEnterLike ||
                      !shouldSaveMappingOnKey(event.key, {
                        isComposing: event.nativeEvent.isComposing,
                        keyCode: event.nativeEvent.keyCode,
                      })
                    ) {
                      if (isEnterLike) event.preventDefault();
                      return;
                    }
                    event.preventDefault();
                    saveMapping();
                  }}
                  onChange={(event) => {
                    dirtyRef.current = true;
                    setDirty(true);
                    setEditedColumns((prev) => new Set(prev).add(option));
                    setMappingSaved(false);
                    setMappingSaveFailed(false);
                    setMappingDraft((current) => ({
                      ...current,
                      [option]: event.target.value,
                    }));
                  }}
                  className="h-8 rounded-md border border-border bg-surface px-2 text-sm text-foreground"
                  data-testid={`board-linear-mapping-${option}`}
                />
              </label>
            ))}
          </div>
          <span className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={mappingDisabled}
              onClick={saveMapping}
              data-testid="board-linear-mapping-save"
            >
              {intl.formatMessage({ id: "board.mapping.save" })}
            </Button>
            {mappingSaved ? (
              <span role="status" className="text-xs text-muted-foreground">
                {intl.formatMessage({ id: "board.mapping.saved" })}
              </span>
            ) : null}
            {mappingSaveFailed ? (
              <span role="alert" className="text-xs text-destructive">
                {intl.formatMessage({ id: "board.mapping.saveFailed" })}
              </span>
            ) : null}
          </span>
        </div>
      ) : null}
    </form>
  );
}
