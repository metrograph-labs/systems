/** The kinds of NIC: one host with each kind, and the table of their features. */
import type { ReactElement } from "react";
import { CATALOG } from "../atlas/catalog.ts";
import { KINDS_SCENE, KINDS_STORY } from "../atlas/kinds.ts";
import { NIC_FEATURES, type Support } from "../atlas/records/nics.ts";
import AtlasStage from "./AtlasStage.tsx";

const WORDS: Readonly<Record<Support, string>> = { yes: "Yes", no: "No", software: "In software", below: "Device below" };

/** The table of the features of each kind of NIC. */
export function NicTable(): ReactElement {
  return (
    <div className="sy-scroll not-content">
      <table className="sy-table">
        <caption>The features of each kind of NIC</caption>
        <thead>
          <tr>
            <th scope="col">Kind</th>
            <th scope="col">Queues</th>
            <th scope="col">RSS</th>
            <th scope="col">Checksum</th>
            <th scope="col">TSO</th>
            <th scope="col">Timestamps</th>
            <th scope="col">Source</th>
          </tr>
        </thead>
        <tbody>
          {Object.entries(NIC_FEATURES).map(([id, features]) => (
            <tr key={id}>
              <th scope="row">{CATALOG.get(id)!.short}</th>
              <td>{features.queues}</td>
              {[features.rss, features.checksum, features.segments, features.timestamps].map((support, index) => (
                <td key={index} className="at-support" data-support={support}>
                  {WORDS[support]}
                </td>
              ))}
              <td>{features.source.href === undefined ? features.source.text : <a href={features.source.href}>{features.source.text}</a>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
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
