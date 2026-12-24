/** The page of the path in the host: one send or one receive, and a train of frames in the receive ring. */
import { useMemo, useState, type ReactElement } from "react";
import { quantity, valueIn } from "@mark1russell7/quantity";
import type { ReceiveSchedule } from "@mark1russell7/automata";
import { HOST_DEFAULTS, HOST_PRESETS, MEMORY_SCENE, MEMORY_STORY, hostOf, trainOf, trainText, type HostSettings } from "../atlas/host.ts";
import { say } from "../model/lens.ts";
import AtlasStage from "./AtlasStage.tsx";
import { AmountKnob, Choice, CountKnob, OptionalTimeKnob } from "./Knobs.tsx";
import { useWidth } from "./Strip.tsx";

const ROW = 7;
const FOOT = 20;

/** The chart of the ring: one line for each frame, from its arrival to the end of NAPI. A cross is a drop, and a dashed line is an interrupt. */
export function RingChart(props: { readonly schedule: ReceiveSchedule; readonly width: number }): ReactElement {
  const { schedule, width } = props;
  const end = Math.max(1, ...schedule.outcomes.map((outcome) => (outcome.kind === "received" ? outcome.done : outcome.at)));
  const x = (time: number): number => 6 + (time / end) * (width - 12);
  const height = schedule.outcomes.length * ROW + FOOT + 4;
  return (
    <svg className="at-ring" width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={trainText(schedule)}>
      {schedule.interrupts.map((time, index) => (
        <line key={index} className="at-ring-irq" x1={x(time)} x2={x(time)} y1={0} y2={height - FOOT}>
          <title>{`Interrupt at ${say(quantity(time, "ns"))}`}</title>
        </line>
      ))}
      {schedule.outcomes.map((outcome, index) => {
        const y = 5 + index * ROW;
        return outcome.kind === "received" ? (
          <line key={index} className="at-ring-frame" x1={x(outcome.at)} x2={x(outcome.done)} y1={y} y2={y}>
            <title>{`Frame ${index + 1}: in the ring for ${say(quantity(outcome.done - outcome.at, "ns"))}`}</title>
          </line>
        ) : (
          <path key={index} className="at-ring-drop" d={`M${x(outcome.at) - 3} ${y - 3}l6 6M${x(outcome.at) + 3} ${y - 3}l-6 6`}>
            <title>{`Frame ${index + 1}: dropped, the ring is full`}</title>
          </path>
        );
      })}
      <text className="at-ring-tick" x={6} y={height - 5}>
        0
      </text>
      <text className="at-ring-tick" x={width - 6} y={height - 5} textAnchor="end">
        {say(quantity(end, "ns"))}
      </text>
    </svg>
  );
}

/** The panel of the train, for a receive. */
export function RingPanel(props: { readonly settings: HostSettings }): ReactElement {
  const [ref, width] = useWidth();
  const schedule = useMemo(() => trainOf(props.settings), [props.settings]);
  return (
    <section className="sy-frame rp-stage not-content" aria-label="A train of frames in the receive ring">
      <header className="sy-head">
        <div className="sy-title">
          <strong>What does the ring do with a train of frames?</strong>
        </div>
      </header>
      <div className="rp-headline">
        <p aria-live="polite">{trainText(schedule)}</p>
        <p className="sy-muted">Each line is one frame, from its arrival to the end of NAPI. A dashed line is an interrupt, and a cross is a drop.</p>
      </div>
      <div className="sy-body" ref={ref}>
        <RingChart schedule={schedule} width={width} />
      </div>
    </section>
  );
}

const NODES = [
  { id: 0, label: "Node 0" },
  { id: 1, label: "Node 1" },
];

export default function AtlasHost(props: { readonly start?: Partial<HostSettings> }): ReactElement {
  const [settings, setSettings] = useState<HostSettings>({ ...HOST_DEFAULTS, ...props.start });
  const [preset, setPreset] = useState<string | null>(props.start === undefined ? "send" : null);
  const { scene, story } = useMemo(() => hostOf(settings), [settings]);
  const change = (next: Partial<HostSettings>): void => {
    setSettings({ ...settings, ...next });
    setPreset(null);
  };
  const receive = settings.direction === "receive";
  const node = (label: string, key: "program" | "interrupt" | "card"): ReactElement => <Choice label={label} name={label} options={NODES} value={settings[key]} onChange={(value) => change({ [key]: value })} />;
  return (
    <>
      <AtlasStage
        question="How does the data of a program get to the card, and back?"
        scene={scene}
        story={story}
        first="dma"
        presets={HOST_PRESETS.map((each) => (
          <button
            key={each.id}
            type="button"
            className="sy-button"
            aria-pressed={preset === each.id}
            onClick={() => {
              setSettings({ ...HOST_DEFAULTS, ...each.settings });
              setPreset(each.id);
            }}
          >
            {each.label}
          </button>
        ))}
        controls={
          <div className="sy-knobs">
            <Choice
              label="Direction"
              name="Direction"
              options={[
                { id: "send", label: "Send" },
                { id: "receive", label: "Receive" },
              ]}
              value={settings.direction}
              onChange={(direction) => change({ direction: direction as HostSettings["direction"] })}
            />
            {node("The program", "program")}
            {node("The interrupt", "interrupt")}
            {node("The card", "card")}
            <AmountKnob label="Length of the frame" value={quantity(settings.bytes, "B")} unit="B" min={60} max={9014} step={1} onChange={(bytes) => change({ bytes: valueIn(bytes, "B") })} />
            <Choice label="PCIe generation" name="PCIe generation" options={[1, 2, 3, 4, 5].map((id) => ({ id, label: String(id) }))} value={settings.generation} onChange={(generation) => change({ generation: generation as HostSettings["generation"] })} />
            <Choice label="PCIe lanes" name="PCIe lanes" options={[1, 4, 8, 16].map((id) => ({ id, label: String(id) }))} value={settings.lanes} onChange={(lanes) => change({ lanes })} />
            <Choice label="Wire, in Gbit/s" name="Wire" options={[1, 10, 25, 100].map((id) => ({ id, label: String(id) }))} value={settings.wire} onChange={(wire) => change({ wire })} />
            <OptionalTimeKnob label="The card holds an interrupt" name="The card holds an interrupt" value={quantity(settings.usecs, "us")} unit="us" min={1} max={500} onValue={50} onChange={(usecs) => change({ usecs: Math.round(valueIn(usecs, "us")) })} />
            <CountKnob label="Frames that stop the hold, 0 is no limit" value={settings.frames} min={0} max={64} onChange={(frames) => change({ frames })} />
            {receive ? (
              <>
                <Choice label="Descriptors of the ring" name="Descriptors of the ring" options={[16, 64, 256, 1024].map((id) => ({ id, label: String(id) }))} value={settings.ring} onChange={(ring) => change({ ring })} />
                <CountKnob label="Frames of the train" value={settings.train} min={1} max={64} onChange={(train) => change({ train })} />
              </>
            ) : null}
          </div>
        }
      />
      {receive ? <RingPanel settings={settings} /> : null}
    </>
  );
}

/** The small stage of the memory of a group of processes. */
export function AtlasMemory(): ReactElement {
  return <AtlasStage question="Who takes the memory of a process back?" scene={MEMORY_SCENE} story={MEMORY_STORY} first="cgroup" />;
}
