/** The stages of the virtual and offloaded paths. Each stage has its own model in `../atlas/`. */
import { useMemo, useState, type ReactElement } from "react";
import type { FlowTableSchedule, PathSpan } from "@mark1russell7/automata";
import { quantity } from "@mark1russell7/quantity";
import { DATAPLANES, DATAPLANE_DEFAULTS, dataplaneOf, type DataplaneSettings } from "../atlas/dataplane.ts";
import { AWAY_AT, FAILOVER_DEFAULTS, FAILOVER_PRESETS, failoverOf, type FailoverSettings, type FailoverTimes } from "../atlas/failover.ts";
import { FLOW_DEFAULTS, FLOW_PRESETS, REASONS, flowOf, type FlowSettings } from "../atlas/flows.ts";
import { GUEST_DEFAULTS, GUEST_PATHS, guestCounts, guestOf, type GuestSettings } from "../atlas/guest.ts";
import { say } from "../model/lens.ts";
import AtlasTable from "./AtlasTable.tsx";
import { Presets } from "./AtlasKernel.tsx";
import AtlasStage from "./AtlasStage.tsx";
import { Choice, CountKnob } from "./Knobs.tsx";
import { useWidth } from "./Strip.tsx";

/** The settings of a stage with presets. A change of one knob leaves the preset. */
const usePresets = <T extends object>(defaults: T, presets: ReadonlyArray<{ readonly id: string; readonly settings: Partial<T> }>, start: Partial<T> | undefined): { readonly settings: T; readonly preset: string | null; readonly change: (next: Partial<T>) => void; readonly choose: (id: string) => void } => {
  const [now, setNow] = useState<{ readonly settings: T; readonly preset: string | null }>({ settings: { ...defaults, ...start }, preset: start === undefined ? presets[0]!.id : null });
  return {
    ...now,
    change: (next) => setNow({ settings: { ...now.settings, ...next }, preset: null }),
    choose: (id) => setNow({ settings: { ...defaults, ...presets.find((each) => each.id === id)!.settings }, preset: id }),
  };
};

const DIRECTIONS = [
  { id: "send", label: "Send" },
  { id: "receive", label: "Receive" },
] as const;

/** The table of the paths: the copies of the host, the stops of the guest, and the filters of the host. */
export function GuestTable(props: { readonly path: GuestSettings["path"] }): ReactElement {
  return (
    <AtlasTable label="The work for one frame on each path">
      <table className="sy-table at-rules">
        <caption>The work for one frame on each path</caption>
        <thead>
          <tr>
            <th scope="col">Path</th>
            <th scope="col">Copies, send</th>
            <th scope="col">Copies, receive</th>
            <th scope="col">Stops of the guest, send</th>
            <th scope="col">The filters of the host see it</th>
          </tr>
        </thead>
        <tbody>
          {GUEST_PATHS.map(({ id, label, note }) => {
            const [send, receive] = [guestCounts({ path: id, direction: "send" }), guestCounts({ path: id, direction: "receive" })];
            return (
              <tr key={id} data-met={id === props.path ? "true" : "passed"}>
                <td>
                  {label}: {note}
                </td>
                <td>{send.copies}</td>
                <td>{receive.copies}</td>
                <td>{send.exits}</td>
                <td>{send.host ? "yes" : "no"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </AtlasTable>
  );
}

export function AtlasGuest(props: { readonly start?: Partial<GuestSettings> }): ReactElement {
  const [settings, setSettings] = useState<GuestSettings>({ ...GUEST_DEFAULTS, ...props.start });
  const { scene, story } = useMemo(() => guestOf(settings), [settings]);
  return (
    <>
      <AtlasStage
        question="Who moves the frame of a guest?"
        scene={scene}
        story={story}
        presets={<Presets presets={GUEST_PATHS} now={settings.path} choose={(path) => setSettings({ ...settings, path: path as GuestSettings["path"] })} />}
        controls={
          <div className="sy-knobs">
            <Choice label="Direction" name="Direction" options={DIRECTIONS} value={settings.direction} onChange={(direction) => setSettings({ ...settings, direction })} />
          </div>
        }
      />
      <GuestTable path={settings.path} />
    </>
  );
}

const PATH_NAMES: Readonly<Record<PathSpan["path"], string>> = { primary: "the virtual function", standby: "the standby path", lost: "lost" };
const LANE = 26;

/** The chart of the two directions: one bar for each span of time, and a line at the time of the packets of the story. */
export function SpanChart(props: { readonly times: FailoverTimes; readonly moment: number; readonly width: number }): ReactElement {
  const { times, moment, width } = props;
  const x = (time: number): number => 6 + (time / times.until) * (width - 12);
  const lanes = [
    { label: "The guest sends", spans: times.send },
    { label: "The guest receives", spans: times.receive },
  ];
  const height = lanes.length * (LANE + 18) + 20;
  return (
    <svg className="at-ring" width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label="The path of the two directions over the time">
      {lanes.map(({ label, spans }, lane) => (
        <g key={label}>
          <text className="at-ring-tick" x={6} y={lane * (LANE + 18) + 12}>
            {label}
          </text>
          {spans.map((span) => (
            <rect key={span.from} className="at-span" data-path={span.path} x={x(span.from)} y={lane * (LANE + 18) + 18} width={Math.max(1, x(span.to) - x(span.from))} height={LANE - 8}>
              <title>{`${label}: ${PATH_NAMES[span.path]}, for ${say(quantity(span.to - span.from, "ns"))}`}</title>
            </rect>
          ))}
        </g>
      ))}
      <line className="at-ring-irq" x1={x(moment * 1e6)} x2={x(moment * 1e6)} y1={0} y2={height - 18}>
        <title>The time of the two packets of the story</title>
      </line>
      <text className="at-ring-tick" x={6} y={height - 4}>
        0
      </text>
      <text className="at-ring-tick" x={width - 6} y={height - 4} textAnchor="end">
        {say(quantity(times.until, "ns"))}
      </text>
    </svg>
  );
}

/** A panel with a chart under a stage. It gives the width of the panel to the chart. */
function Panel(props: { readonly title: string; readonly text: string; readonly chart: (width: number) => ReactElement }): ReactElement {
  const [ref, width] = useWidth();
  return (
    <section className="sy-frame rp-stage not-content" aria-label={props.title}>
      <header className="sy-head">
        <div className="sy-title">
          <strong>{props.title}</strong>
        </div>
      </header>
      <div className="rp-headline">
        <p className="sy-muted">{props.text}</p>
      </div>
      <div className="sy-body" ref={ref}>
        {props.chart(width)}
      </div>
    </section>
  );
}

export function AtlasFailover(props: { readonly start?: Partial<FailoverSettings> }): ReactElement {
  const { settings, preset, change, choose } = usePresets(FAILOVER_DEFAULTS, FAILOVER_PRESETS, props.start);
  const { scene, story, times } = useMemo(() => failoverOf(settings), [settings]);
  return (
    <>
      <AtlasStage
        question="What does the guest lose when its function goes away?"
        scene={scene}
        story={story}
        first="failover"
        presets={<Presets presets={FAILOVER_PRESETS} now={preset} choose={choose} />}
        controls={
          <div className="sy-knobs">
            <CountKnob label="Time of the two packets, in ms" value={settings.moment} min={0} max={Math.round(times.until / 1e6) - 1} onChange={(moment) => change({ moment })} />
            <CountKnob label="The function is away, in ms" value={settings.away} min={100} max={10_000} onChange={(away) => change({ away })} />
            <CountKnob label="The guest sees a change after, in ms" value={settings.notice} min={0} max={2000} onChange={(notice) => change({ notice })} />
            <CountKnob label="The network sees a change after, in ms" value={settings.move} min={0} max={2000} onChange={(move) => change({ move })} />
            <CountKnob label="Packets in one second, each direction" value={settings.rate} min={1} max={1_000_000} onChange={(rate) => change({ rate })} />
          </div>
        }
      />
      <Panel title="Which path does each direction use?" text={`The function goes away at ${say(quantity(AWAY_AT, "ms"))}. A pale bar is the standby path, and a marked bar is lost traffic. The dashed line is the time of the two packets.`} chart={(width) => <SpanChart times={times} moment={settings.moment} width={width} />} />
    </>
  );
}

const ROW = 14;
const LABEL = 58;

/** The chart of the flows: one row for each flow, and one mark for each packet. */
export function FlowChart(props: { readonly schedule: FlowTableSchedule; readonly packet: { readonly at: number; readonly flow: string }; readonly width: number }): ReactElement {
  const { schedule, packet, width } = props;
  const end = Math.max(1, schedule.outcomes.at(-1)?.at ?? 1);
  const flows = [...new Set(schedule.outcomes.map((outcome) => outcome.flow))];
  const height = flows.length * ROW + 24;
  const x = (time: number): number => LABEL + (time / end) * (width - LABEL - 10);
  return (
    <svg className="at-ring" width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`The path of ${schedule.outcomes.length} packets in ${flows.length} flows`}>
      {flows.map((flow, row) => (
        <text key={flow} className="at-ring-tick" x={2} y={row * ROW + 12}>
          Flow {flow}
        </text>
      ))}
      {schedule.outcomes.map((outcome) => (
        <circle key={`${outcome.flow} ${outcome.at}`} className="at-flow" data-path={outcome.path} data-now={outcome.at === packet.at && outcome.flow === packet.flow ? "true" : undefined} cx={x(outcome.at)} cy={flows.indexOf(outcome.flow) * ROW + 8} r={4}>
          <title>{`Flow ${outcome.flow}, at ${say(quantity(outcome.at, "ns"))}: ${REASONS[outcome.reason]}`}</title>
        </circle>
      ))}
      <text className="at-ring-tick" x={LABEL} y={height - 4}>
        0
      </text>
      <text className="at-ring-tick" x={width - 6} y={height - 4} textAnchor="end">
        {say(quantity(end, "ns"))}
      </text>
    </svg>
  );
}

export function AtlasFlows(props: { readonly start?: Partial<FlowSettings> }): ReactElement {
  const { settings, preset, change, choose } = usePresets(FLOW_DEFAULTS, FLOW_PRESETS, props.start);
  const { scene, story, schedule, packet } = useMemo(() => flowOf(settings), [settings]);
  return (
    <>
      <AtlasStage
        question="Which packets does the card do alone?"
        scene={scene}
        story={story}
        first="flow-table"
        presets={<Presets presets={FLOW_PRESETS} now={preset} choose={choose} />}
        controls={
          <div className="sy-knobs">
            <Choice
              label="The virtual switch operates on"
              name="The virtual switch operates on"
              options={[
                { id: "host", label: "The host" },
                { id: "card", label: "The cores of the card" },
              ]}
              value={settings.slow}
              onChange={(slow) => change({ slow: slow as FlowSettings["slow"] })}
            />
            <CountKnob label="The flow of the packet" value={Math.min(settings.flow, settings.flows)} min={1} max={settings.flows} onChange={(flow) => change({ flow })} />
            <CountKnob label="The number of the packet" value={Math.min(settings.packet, settings.packets)} min={1} max={settings.packets} onChange={(number) => change({ packet: number })} />
            <CountKnob label="Flows" value={settings.flows} min={1} max={24} onChange={(flows) => change({ flows })} />
            <CountKnob label="Entries of the table" value={settings.capacity} min={0} max={64} onChange={(capacity) => change({ capacity })} />
            <CountKnob label="Time to install an entry, in µs" value={settings.install} min={0} max={5000} onChange={(install) => change({ install })} />
            <CountKnob label="Time between two packets of a flow, in µs" value={settings.gap} min={1} max={5000} onChange={(gap) => change({ gap })} />
          </div>
        }
      />
      <Panel title="Which path does each packet take?" text="Each mark is one packet. A full mark is a packet that the card does alone. An open mark took the slow path. The large mark is the packet of the story." chart={(width) => <FlowChart schedule={schedule} packet={packet} width={width} />} />
    </>
  );
}

const EVENTS = [
  { id: "packet", label: "A pod connects to a Service" },
  { id: "probe", label: "A pod fails its probe" },
];

export function AtlasDataplane(props: { readonly start?: Partial<DataplaneSettings> }): ReactElement {
  const [settings, setSettings] = useState<DataplaneSettings>({ ...DATAPLANE_DEFAULTS, ...props.start });
  const { scene, story } = useMemo(() => dataplaneOf(settings), [settings]);
  return (
    <AtlasStage
      question="Who sends a packet of a Service to a pod?"
      scene={scene}
      story={story}
      first="agent"
      presets={<Presets presets={EVENTS} now={settings.event} choose={(event) => setSettings({ ...settings, event: event as DataplaneSettings["event"] })} />}
      controls={
        <div className="sy-knobs">
          <Choice label="Dataplane" name="Dataplane of the node" options={DATAPLANES.map((id) => ({ id, label: id }))} value={settings.dataplane} onChange={(dataplane) => setSettings({ ...settings, dataplane })} />
        </div>
      }
    />
  );
}
