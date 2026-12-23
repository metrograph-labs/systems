/** A host or a cluster from its records. A reader pastes the output of each command, and the page reads it in the browser. */
import { useMemo, useState, type ReactElement } from "react";
import { CLUSTER_COMMAND, HOST_INPUTS, cardView, cardsOf, chainsView, clusterView, devicesView, kernelHostOf, readClusterText, readHost, spacesOf, type HostInput, type HostTexts } from "../atlas/real.ts";
import { SAMPLE_CLUSTER, SAMPLE_HOST } from "../atlas/samples/host.ts";
import AtlasKernel from "./AtlasKernel.tsx";
import { NicTable } from "./AtlasNics.tsx";
import AtlasStage from "./AtlasStage.tsx";
import { Choice, SelectKnob } from "./Knobs.tsx";

/** One output that a reader can paste. */
function PasteField(props: { readonly label: string; readonly command: string; readonly text: string; readonly change: (text: string) => void }): ReactElement {
  return (
    <label className="at-paste">
      <span>
        {props.label}: <code>{props.command}</code>
      </span>
      <textarea rows={3} spellCheck={false} autoComplete="off" value={props.text} onChange={(event) => props.change(event.target.value)} />
    </label>
  );
}

/** What the readers did not understand. */
export function Problems(props: { readonly problems: readonly string[] }): ReactElement | null {
  if (props.problems.length === 0) return null;
  return (
    <ul className="at-problems not-content" role="status">
      {props.problems.map((problem) => (
        <li key={problem}>{problem}</li>
      ))}
    </ul>
  );
}

/** The scenes of one host: its devices, its chains, each card, and the way of one packet. */
export function RealHost(props: { readonly texts: HostTexts; readonly start?: string }): ReactElement {
  const [chosen, setChosen] = useState(props.start ?? "devices");
  const host = useMemo(() => readHost(props.texts), [props.texts]);
  const cards = useMemo(() => cardsOf(host), [host]);
  const kernel = useMemo(() => kernelHostOf(host), [host]);
  const chains = useMemo(() => chainsView(host), [host]);
  const options = [{ id: "devices", label: "The devices" }, ...(chains === null ? [] : [{ id: "chains", label: "The chains of the rules" }]), ...cards.map(({ link }) => ({ id: `card ${link.name}`, label: `The card ${link.name}` }))];
  // the records can lose the card that a reader selected
  const now = options.some(({ id }) => id === chosen) ? chosen : "devices";
  const view = useMemo(() => {
    const card = cards.find(({ link }) => now === `card ${link.name}`);
    return card !== undefined ? cardView(card) : now === "chains" && chains !== null ? chains : devicesView(host);
  }, [host, cards, chains, now]);
  if (host.links.length === 0 && host.rules.chains.length === 0) {
    return (
      <>
        <Problems problems={host.problems} />
        <p className="not-content sy-muted">There is no device and no rule to draw. Paste the output of the first command.</p>
      </>
    );
  }
  return (
    <>
      <Problems problems={host.problems} />
      <AtlasStage
        key={now}
        question="Which parts does this host have?"
        scene={view.scene}
        story={view.story}
        controls={
          <div className="sy-knobs">
            <SelectKnob label="The drawing shows" value={now} options={options} onChange={setChosen} />
          </div>
        }
      />
      {cards.length === 0 ? null : (
        <NicTable caption="The cards of this host" rows={cards.map(({ link, features, pci }) => ({ id: link.name, name: link.name, features, source: { text: pci?.model ?? "The records of this host" } }))} />
      )}
      <AtlasKernel key={kernel.peers.map(({ address }) => address).join(" ")} host={kernel} />
    </>
  );
}

/** The scene of one cluster, by namespace. */
export function RealCluster(props: { readonly text: string; readonly start?: string }): ReactElement {
  const [chosen, setChosen] = useState(props.start ?? "");
  const { cluster, problems } = useMemo(() => readClusterText(props.text), [props.text]);
  const spaces = spacesOf(cluster);
  const space = spaces.includes(chosen) ? chosen : (spaces[0] ?? "");
  const view = useMemo(() => clusterView(cluster, space), [cluster, space]);
  return (
    <>
      <Problems problems={problems} />
      {view === null ? (
        <p className="not-content sy-muted">There is no pod and no Service to draw. Paste the output of the command.</p>
      ) : (
        <AtlasStage
          key={space}
          question="Which pods can a Service send a connection to?"
          scene={view.scene}
          story={view.story}
          controls={
            <div className="sy-knobs">
              <SelectKnob label="Namespace" value={space} options={spaces.map((id) => ({ id, label: id }))} onChange={setChosen} />
            </div>
          }
        />
      )}
    </>
  );
}

type Records = "sample" | "own";

export default function AtlasReal(props: { readonly start?: "host" | "cluster"; readonly records?: Records }): ReactElement {
  const [subject, setSubject] = useState<"host" | "cluster">(props.start ?? "host");
  const [records, setRecords] = useState<Records>(props.records ?? "sample");
  const [texts, setTexts] = useState<HostTexts>({});
  const [cluster, setCluster] = useState("");
  const own = records === "own";
  return (
    <>
      <div className="sy-knobs not-content">
        <Choice
          label="Show"
          name="Show"
          options={[
            { id: "host", label: "A host" },
            { id: "cluster", label: "A cluster" },
          ]}
          value={subject}
          onChange={(id) => setSubject(id as typeof subject)}
        />
        <Choice
          label="The records"
          name="The records"
          options={[
            { id: "sample", label: "The sample" },
            { id: "own", label: "Your own" },
          ]}
          value={records}
          onChange={(id) => setRecords(id as Records)}
        />
      </div>
      {own ? (
        <div className="at-pastes not-content">
          <p>The page reads the text in your browser, and it sends it to no server. When you close the page, the text is gone.</p>
          {subject === "host" ? (
            HOST_INPUTS.map(({ id, label, command }) => <PasteField key={id} label={label} command={command} text={texts[id] ?? ""} change={(text) => setTexts((before) => ({ ...before, [id satisfies HostInput]: text }))} />)
          ) : (
            <PasteField label="The cluster" command={CLUSTER_COMMAND} text={cluster} change={setCluster} />
          )}
        </div>
      ) : null}
      {subject === "host" ? <RealHost texts={own ? texts : SAMPLE_HOST} /> : <RealCluster text={own ? cluster : SAMPLE_CLUSTER} />}
    </>
  );
}
