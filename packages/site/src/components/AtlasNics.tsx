/** The kinds of NIC: one host with each kind, and the table of their features. */
import type { ReactElement } from "react";
import { CATALOG } from "../atlas/catalog.ts";
import { KINDS_SCENE, KINDS_STORY } from "../atlas/kinds.ts";
import type { Source } from "../atlas/part.ts";
import { NIC_FEATURES, type NicFeatures, type Support } from "../atlas/records/nics.ts";
import AtlasTable from "./AtlasTable.tsx";
import AtlasStage from "./AtlasStage.tsx";

const WORDS: Readonly<Record<Support, string>> = { yes: "Yes", no: "No", software: "In software", below: "Device below", off: "Off", unknown: "Not known" };

/** A row of the table: the name of a NIC, its features, and the source of the row. */
export interface NicRow {
  readonly id: string;
  readonly name: string;
  readonly features: NicFeatures;
  readonly source: Source;
}

const KIND_ROWS: readonly NicRow[] = Object.entries(NIC_FEATURES).map(([id, features]) => ({ id, name: CATALOG.get(id)!.short, features, source: features.source }));

/** The table of the features of each kind of NIC, or of the cards of one host. */
export function NicTable(props: { readonly rows?: readonly NicRow[]; readonly caption?: string }): ReactElement {
  return (
    <AtlasTable label={props.caption ?? "The features of each kind of NIC"}>
      <table className="sy-table">
        <caption>{props.caption ?? "The features of each kind of NIC"}</caption>
        <thead>
          <tr>
            <th scope="col">{props.rows === undefined ? "Kind" : "Card"}</th>
            <th scope="col">Queues</th>
            <th scope="col">RSS</th>
            <th scope="col">Checksum</th>
            <th scope="col">TSO</th>
            <th scope="col">Timestamps</th>
            <th scope="col">Source</th>
          </tr>
        </thead>
        <tbody>
          {(props.rows ?? KIND_ROWS).map(({ id, name, features, source }) => (
            <tr key={id}>
              <th scope="row">{name}</th>
              <td>{features.queues}</td>
              {[features.rss, features.checksum, features.segments, features.timestamps].map((support, index) => (
                <td key={index} className="at-support" data-support={support}>
                  {WORDS[support]}
                </td>
              ))}
              <td>{source.href === undefined ? source.text : <a href={source.href}>{source.text}</a>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </AtlasTable>
  );
}

export default function AtlasNics(): ReactElement {
  return (
    <>
      <AtlasStage question="Which kinds of NIC does a host have?" scene={KINDS_SCENE} story={KINDS_STORY} first="nic-queues" />
      <NicTable />
    </>
  );
}
