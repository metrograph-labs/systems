/** The first page of the atlas: the path of one request as a scene. */
import type { ReactElement } from "react";
import { REQUEST_SCENE, REQUEST_STORY } from "../atlas/scenes.ts";
import AtlasStage from "./AtlasStage.tsx";

export default function AtlasIndex(): ReactElement {
  return <AtlasStage question="Which parts does one request go through?" scene={REQUEST_SCENE} story={REQUEST_STORY} />;
}
