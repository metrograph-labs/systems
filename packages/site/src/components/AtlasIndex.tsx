/**
 * The first page of the atlas. A stage shows one of three scenes, which together have a part of each level. Under it, one
 * timeline has a lane for each level.
 */
import { useRef, useState, type ReactElement } from "react";
import { LEVEL_VIEWS, type LevelRecord, type LevelView } from "../atlas/levels.ts";
import AtlasLevels from "./AtlasLevels.tsx";
import AtlasStage from "./AtlasStage.tsx";

export default function AtlasIndex(props: { readonly records?: readonly LevelRecord[] }): ReactElement {
  const [id, setId] = useState<LevelView["id"]>("request");
  const top = useRef<HTMLDivElement>(null);
  const view = LEVEL_VIEWS.find((each) => each.id === id)!;
  const open = (next: LevelView["id"]): void => {
    setId(next);
    top.current?.scrollIntoView();
  };
  return (
    <>
      <div ref={top}>
        <AtlasStage
          key={view.id}
          question={view.question}
          scene={view.scene}
          story={view.story}
          presets={LEVEL_VIEWS.map((each) => (
            <button key={each.id} type="button" className="sy-button" aria-pressed={each.id === id} onClick={() => setId(each.id)}>
              {each.label}
            </button>
          ))}
        />
      </div>
      <AtlasLevels records={props.records ?? NONE} open={open} />
    </>
  );
}

const NONE: readonly LevelRecord[] = [];
