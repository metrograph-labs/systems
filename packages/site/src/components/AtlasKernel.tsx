/** The page of the kernel: one packet through the rules of a host, the rules as a table, and one connect with its queues. */
import { useMemo, useState, type ReactElement } from "react";
import { CONNECT_DEFAULTS, CONNECT_PRESETS, connectOf, type ConnectSettings } from "../atlas/connect.ts";
import { HOSTS, KERNEL_DEFAULTS, KERNEL_PRESETS, hostById, kernelOf, ruleRows, type KernelHost, type KernelSettings } from "../atlas/kernel.ts";
import type { NetfilterPath } from "@mark1russell7/automata";
import AtlasTable from "./AtlasTable.tsx";
import AtlasStage from "./AtlasStage.tsx";
import { Choice, CountKnob, SelectKnob } from "./Knobs.tsx";

/** The buttons of the presets. A press sets the settings of the page. */
export function Presets(props: { readonly presets: ReadonlyArray<{ readonly id: string; readonly label: string }>; readonly now: string | null; readonly choose: (id: string) => void }): ReactElement {
  return (
    <>
      {props.presets.map((each) => (
        <button key={each.id} type="button" className="sy-button" aria-pressed={props.now === each.id} onClick={() => props.choose(each.id)}>
          {each.label}
        </button>
      ))}
    </>
  );
}

/** The rules of a host. A rule that the packet met has its result, and the other rules are pale. */
export function RuleTable(props: { readonly host: KernelHost; readonly path: NetfilterPath }): ReactElement {
  const { host, path } = props;
  const groups = useMemo(() => ruleRows(host.rules.chains, path), [host, path]);
  if (groups.length === 0) return <p className="sy-muted">This host has no rules, thus each hook lets the packet go on.</p>;
  return (
    <AtlasTable label="The rules of the host">
      <table className="sy-table at-rules">
        <caption>The rules of {host.label.toLowerCase()}, and what each one did with the packet</caption>
        <thead>
          <tr>
            <th scope="col">Rule</th>
            <th scope="col">What it says</th>
            <th scope="col">For this packet</th>
          </tr>
        </thead>
        {groups.map(({ title, rows, chain }) => (
          <tbody key={title}>
            <tr>
              <th scope="rowgroup" colSpan={3}>
                {title}
              </th>
            </tr>
            {rows.map((row, index) => (
              <tr key={index} data-met={row.result === null ? undefined : row.result === "no match" ? "passed" : "true"}>
                <td>{index < chain.rules.length ? index + 1 : ""}</td>
                <td>{row.text}</td>
                <td>{row.result ?? "not met"}</td>
              </tr>
            ))}
          </tbody>
        ))}
      </table>
    </AtlasTable>
  );
}

/** A rule of the host makes a random choice, as the rules of a Service do. */
const choosesPod = (host: KernelHost): boolean => host.rules.chains.some((chain) => chain.rules.some((rule) => rule.statements.some((each) => each.kind === "map" && each.buckets !== undefined)));

/** The ports of the samples, and the ports that the rules of the host name. */
const portsOf = (host: KernelHost, now: number): number[] => {
  const named = host.rules.chains.flatMap((chain) => chain.rules).flatMap((rule) => rule.statements).flatMap((each) => (each.kind === "match" && each.fields.length === 1 && each.fields[0] === "destination-port" ? (typeof each.pattern === "object" && "any" in each.pattern ? each.pattern.any : [each.pattern]) : []));
  return [...new Set([22, 53, 80, 443, 5432, 8443, now, ...named.filter((port) => typeof port === "number").slice(0, 8)])];
};

/** The stage of one packet. Without `host`, a reader selects a sample host. With it, the packet meets the rules of that host. */
export default function AtlasKernel(props: { readonly start?: Partial<KernelSettings>; readonly host?: KernelHost }): ReactElement {
  const own = props.host;
  const find = (id: string): KernelHost => (own?.id === id ? own : hostById(id));
  const [settings, setSettings] = useState<KernelSettings>({ ...KERNEL_DEFAULTS, ...(own === undefined ? {} : { host: own.id, destination: own.peers[0]!.address, source: own.peers[1]!.address }), ...props.start });
  const [preset, setPreset] = useState<string | null>(props.start === undefined && own === undefined ? "accept" : null);
  const host = find(settings.host);
  const { scene, story, path } = useMemo(() => kernelOf(settings, host), [settings, host]);
  const change = (next: Partial<KernelSettings>): void => {
    setSettings({ ...settings, ...next });
    setPreset(null);
  };
  const peers = (own: string): Array<{ readonly id: string; readonly label: string }> => {
    const known = host.peers.map((peer) => ({ id: peer.address, label: `${peer.label}, ${peer.address}` }));
    return known.some((peer) => peer.id === own) ? known : [{ id: own, label: own }, ...known];
  };
  /** This function changes the host. The addresses of the other host have no meaning there, thus the first peers replace them. */
  const move = (id: string): void => {
    const next = find(id);
    change({ host: id, destination: next.peers[0]!.address, source: settings.from === "program" ? next.addresses[0]! : next.peers[1]!.address });
  };
  return (
    <>
      <AtlasStage
        question="Which rules does one packet meet in the kernel?"
        scene={scene}
        story={story}
        first="ruleset"
        {...(own !== undefined
          ? {}
          : {
              presets: (
                <Presets
                  presets={KERNEL_PRESETS}
                  now={preset}
                  choose={(id) => {
                    setSettings({ ...KERNEL_DEFAULTS, ...KERNEL_PRESETS.find((each) => each.id === id)!.settings });
                    setPreset(id);
                  }}
                />
              ),
            })}
        controls={
          <div className="sy-knobs">
            {own === undefined ? <SelectKnob label="The host" options={HOSTS.map(({ id, label }) => ({ id, label }))} value={settings.host} onChange={move} /> : null}
            <Choice
              label="The packet comes from"
              name="The packet comes from"
              options={[
                { id: "wire", label: "The wire" },
                { id: "program", label: "A program" },
              ]}
              value={settings.from}
              onChange={(from) => change({ from: from as KernelSettings["from"], source: from === "program" ? (host.addresses[0] ?? settings.source) : host.peers[1]!.address })}
            />
            <SelectKnob label="Source" options={peers(settings.source)} value={settings.source} onChange={(source) => change({ source })} />
            <SelectKnob label="Destination" options={peers(settings.destination)} value={settings.destination} onChange={(destination) => change({ destination })} />
            <Choice label="Protocol" name="Protocol" options={(["tcp", "udp", "icmp"] as const).map((id) => ({ id, label: id.toUpperCase() }))} value={settings.protocol} onChange={(protocol) => change({ protocol: protocol as KernelSettings["protocol"] })} />
            {settings.protocol === "icmp" ? null : <SelectKnob label="Destination port" options={portsOf(host, settings.port).map((port) => ({ id: String(port), label: String(port) }))} value={String(settings.port)} onChange={(port) => change({ port: Number(port) })} />}
            <Choice
              label="The connection"
              name="The connection"
              options={[
                { id: "new", label: "New" },
                { id: "established", label: "Established" },
              ]}
              value={settings.state}
              onChange={(state) => change({ state: state as KernelSettings["state"] })}
            />
            {choosesPod(host) ? (
              <Choice
                label="The random choice of a pod"
                name="The random choice of a pod"
                options={[
                  { id: 0, label: "The first pod" },
                  { id: 0.5, label: "The second pod" },
                ]}
                value={settings.draw}
                onChange={(draw) => change({ draw })}
              />
            ) : null}
          </div>
        }
      />
      <RuleTable host={host} path={path} />
    </>
  );
}

/** The stage of one connect: the local port, the SYN queue and the accept queue. */
export function AtlasConnect(props: { readonly start?: Partial<ConnectSettings> }): ReactElement {
  const [settings, setSettings] = useState<ConnectSettings>({ ...CONNECT_DEFAULTS, ...props.start });
  const [preset, setPreset] = useState<string | null>(props.start === undefined ? "accepted" : null);
  const { scene, story } = useMemo(() => connectOf(settings), [settings]);
  const change = (next: Partial<ConnectSettings>): void => {
    setSettings({ ...settings, ...next });
    setPreset(null);
  };
  return (
    <AtlasStage
      question="Where can a connect stop?"
      scene={scene}
      story={story}
      first="accept-queue"
      presets={
        <Presets
          presets={CONNECT_PRESETS}
          now={preset}
          choose={(id) => {
            setSettings({ ...CONNECT_DEFAULTS, ...CONNECT_PRESETS.find((each) => each.id === id)!.settings });
            setPreset(id);
          }}
        />
      }
      controls={
        <div className="sy-knobs">
          <CountKnob label="Local ports in use for this destination" value={settings.used} min={0} max={settings.ports} onChange={(used) => change({ used })} />
          <CountKnob label="Backlog of listen" value={settings.backlog} min={0} max={512} onChange={(backlog) => change({ backlog })} />
          <Choice label="somaxconn" name="somaxconn" options={[16, 128, 4096].map((id) => ({ id, label: id.toLocaleString("en-US") }))} value={settings.somaxconn} onChange={(somaxconn) => change({ somaxconn })} />
          <CountKnob label="Connections in the accept queue at the SYN" value={settings.waiting} min={0} max={513} onChange={(waiting) => change({ waiting })} />
          <CountKnob label="Connections that join before the last ACK" value={settings.joined} min={0} max={64} onChange={(joined) => change({ joined })} />
          <Choice
            label="tcp_abort_on_overflow"
            name="tcp_abort_on_overflow"
            options={[
              { id: 0, label: "Off: drop" },
              { id: 1, label: "On: reset" },
            ]}
            value={settings.abort ? 1 : 0}
            onChange={(abort) => change({ abort: abort === 1 })}
          />
        </div>
      }
    />
  );
}
