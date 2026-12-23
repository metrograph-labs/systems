/** The catalog of the atlas as a list: each part, by level. The site renders it to HTML when it builds, thus it needs no script. */
import type { ReactElement } from "react";
import { PARTS } from "../atlas/catalog.ts";
import { LEVELS } from "../atlas/part.ts";
import AtlasTable from "./AtlasTable.tsx";

export default function AtlasCatalog(): ReactElement {
  return (
    <AtlasTable label="Each kind of part, by level">
      <table className="sy-table">
        <caption>Each kind of part, by level</caption>
        <thead>
          <tr>
            <th scope="col">Level</th>
            <th scope="col">Part</th>
            <th scope="col">What it does</th>
          </tr>
        </thead>
        <tbody>
          {LEVELS.flatMap((level) =>
            PARTS.filter((part) => part.level === level.id).map((part, index) => (
              <tr key={part.id}>
                <td>{index === 0 ? level.title : ""}</td>
                <td>{part.title}</td>
                <td>{part.what}</td>
              </tr>
            )),
          )}
        </tbody>
      </table>
    </AtlasTable>
  );
}
