import { useCallback, useEffect, useRef, useState } from "react";
import {
  AGENT_PORT,
  INITIAL_BUILD_STATE,
  LOG_RETENTION,
  type BuildMsg,
  type BuildState,
  type PageMsg,
} from "@/lib/protocol";
import { IDLE_TIDY_STATUS, type TidyStatus } from "@/lib/tidy-manager";
import { KEYS, extensionStore } from "@/lib/storage";

type Port = ReturnType<typeof browser.runtime.connect>;

/** Reduce a worker → page message into the local mirror of the build state. */
function reduce(state: BuildState, msg: BuildMsg): BuildState {
  switch (msg.kind) {
    case "snapshot":
      return msg.state;
    case "phase":
      return {
        ...state,
        running: true,
        phase: msg.phase,
        stepIndex: Math.max(state.stepIndex, msg.stepIndex),
        detail: msg.detail,
      };
    case "text":
      return { ...state, narration: state.narration + msg.chunk };
    case "log":
      return { ...state, logs: [...state.logs.slice(-LOG_RETENTION), msg.line] };
    case "done":
      return { ...state, running: false, phase: "done" };
    case "error":
      return { ...state, running: false, phase: "error", error: msg.message };
    default:
      return state; // tidy messages are handled by the caller, not this reducer
  }
}

/**
 * Thin client onto the worker-hosted build. Connects the port, subscribes for a
 * snapshot, and reduces incoming deltas into React state. Every open tab runs
 * one of these, so they all render the same live run. `onDone` receives the
 * candidate notification.
 */
export function useHomepageBuild(onDone: (redesign: boolean) => void) {
  const [state, setState] = useState<BuildState>(INITIAL_BUILD_STATE);
  const [tidy, setTidy] = useState<TidyStatus>(IDLE_TIDY_STATUS);
  const portRef = useRef<Port | null>(null);
  const onDoneRef = useRef(onDone);
  const heardWorkerRef = useRef(false);
  onDoneRef.current = onDone;

  useEffect(() => {
    let disposed = false;

    const handleMsg = (raw: unknown) => {
      heardWorkerRef.current = true;
      const msg = raw as BuildMsg;
      if (msg.kind === "simpleReady") onDoneRef.current(false);
      if (msg.kind === "done") onDoneRef.current(msg.redesign);
      if (msg.kind === "tidyStatus") {
        setTidy(msg.status);
        return;
      }
      if (msg.kind === "tidyLog") return;
      setState((s) => reduce(s, msg));
    };

    const connect = () => {
      if (disposed) return;
      const port = browser.runtime.connect({ name: AGENT_PORT });
      portRef.current = port;
      port.onMessage.addListener(handleMsg);
      port.onDisconnect.addListener(() => {
        portRef.current = null;
        // A disconnect can mean either worker teardown or the ~5 min port cap.
        if (!disposed) setTimeout(connect, 500);
      });
      port.postMessage({ kind: "subscribe" } satisfies PageMsg);
      port.postMessage({ kind: "tidySubscribe" } satisfies PageMsg);
    };

    connect();

    // Paint last-known state instantly if the worker is asleep. Once it has
    // spoken, ignore storage. A late read must not restore a build the
    // restarted worker already dropped.
    void extensionStore.get<BuildState>(KEYS.buildSnapshot).then((snap) => {
      if (!snap?.running || heardWorkerRef.current) return;
      setState((s) => (s.running || s.phase ? s : snap));
    });

    return () => {
      disposed = true;
      portRef.current?.disconnect();
      portRef.current = null;
    };
  }, []);

  const build = useCallback((redesign = false) => {
    portRef.current?.postMessage({ kind: "startBuild", redesign } satisfies PageMsg);
    // Optimistic: flip to the build screen now; the worker's snapshot and
    // deltas take over from here.
    setState({ ...INITIAL_BUILD_STATE, running: true, phase: "setup" });
  }, []);

  const cancel = useCallback(() => {
    portRef.current?.postMessage({ kind: "cancel" } satisfies PageMsg);
  }, []);

  const tidySend = useCallback((kind: "tidyStart" | "tidyApply" | "tidyDismiss" | "tidyUndo") => {
    portRef.current?.postMessage({ kind } satisfies PageMsg);
  }, []);

  const reported = useRef(false);
  const opened = useCallback((outcome: "openedCurrent" | "openedPrevious" | "openedEmpty") => {
    if (reported.current || !portRef.current) return;
    reported.current = true;
    portRef.current.postMessage({ kind: "opened", outcome } satisfies PageMsg);
  }, []);

  const confirm = useCallback((version: string, creative: boolean) => {
    portRef.current?.postMessage({ kind: "confirm", version, creative } satisfies PageMsg);
  }, []);

  return { state, build, cancel, tidy, tidySend, confirm, opened };
}
