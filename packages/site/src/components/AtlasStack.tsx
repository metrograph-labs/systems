/**
 * The stacked view of a scene. The code of the 3D stage is `../atlas/stack.ts`. It comes with a dynamic import
 * when this component starts, thus the first load of a page has no three.js. The flat drawing is in its place until the stage is
 * ready. It stays when the browser has no WebGL 2 or when the code does not come, and a line then tells the cause.
 */
import { useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { CATALOG } from "../atlas/catalog.ts";
import { nodeLabel, type SceneMarks, type StoryToken } from "../atlas/marks.ts";
import { partOf, type Scene } from "../atlas/scene.ts";
import type { OpenStack, StackView } from "../atlas/stack.ts";

/** Where the stage is: its code comes, it is open, the browser cannot show it, its code did not come, or it did not start. */
export type StackState = "loads" | "open" | "no-webgl" | "no-code" | "failed";

/** The line for each state of the stage. An open stage has the line of its controls. */
export const STACK_LINES: Readonly<Record<StackState, string>> = {
  loads: "The stacked view loads.",
  open: "Drag to turn the stack. Click a part to read its card. The keys T and F show the top and the front, and Home shows the first view.",
  "no-webgl": "This browser has no WebGL 2, thus the page shows the flat view.",
  "no-code": "The code of the stacked view did not load, thus the page shows the flat view.",
  failed: "The stacked view did not start, thus the page shows the flat view.",
};

export default function AtlasStack(props: { readonly scene: Scene; readonly marks: SceneMarks; readonly tokens: readonly StoryToken[]; readonly progress: number; readonly selected: string | null; readonly select: (id: string) => void; readonly label: string; readonly flat: ReactNode }): ReactElement {
  const { scene, marks, tokens, progress, selected, label } = props;
  const box = useRef<HTMLDivElement>(null);
  const stack = useRef<OpenStack | null>(null);
  const [state, setState] = useState<StackState>("loads");
  const names = useMemo(() => new Map(scene.nodes.map((node) => [node.id, node.label ?? partOf(CATALOG, node).short])), [scene]);
  const view: StackView = { marks, tokens, names, progress, selected, label };
  // the stage starts one time, and it reads the newest state of the page at that time
  const now = useRef({ view, select: props.select });
  now.current = { view, select: props.select };
  useEffect(() => {
    let live = true;
    // the records of errors come with the stage, thus they are not in the first load
    const errors = import("@mark1russell7/otel-ts/error").catch(() => undefined);
    const fail = (state: "no-code" | "failed", cause: unknown): void => {
      if (live) setState(state);
      void errors.then((module) => module?.reportError(cause, { logger: "atlas", procedure: { name: "open the stacked view" }, attributes: { "atlas.stack.state": state } }));
    };
    void import("../atlas/stack.ts").then(
      ({ openStack }) => {
        if (!live || box.current === null) return;
        try {
          stack.current = openStack(box.current, now.current.view, (id) => now.current.select(id)) ?? null;
          setState(stack.current === null ? "no-webgl" : "open");
        } catch (cause) {
          // a stage that stops in the middle of its start can leave labels in the box
          box.current.replaceChildren();
          fail("failed", cause);
        }
      },
      (cause: unknown) => fail("no-code", cause),
    );
    return () => {
      live = false;
      stack.current?.dispose();
      stack.current = null;
    };
  }, []);
  useEffect(() => stack.current?.show({ marks, tokens, names, progress, selected, label }), [marks, tokens, names, progress, selected, label]);
  return (
    <>
      {state === "open" ? null : props.flat}
      <div className="at-stack" data-state={state} ref={box} />
      <p className="sy-muted at-stack-line" role="status">
        {STACK_LINES[state]}
      </p>
      {state === "open" ? (
        <details className="at-stack-parts">
          <summary>The parts of the stack: {scene.nodes.length}</summary>
          <div className="at-inside" role="group" aria-label="The parts of the stack">
            {scene.nodes.map((node) => (
              <button key={node.id} type="button" className="sy-button" aria-pressed={selected === node.id} aria-label={nodeLabel(CATALOG, node)} onClick={() => props.select(node.id)}>
                {names.get(node.id)}
              </button>
            ))}
          </div>
        </details>
      ) : null}
    </>
  );
}
