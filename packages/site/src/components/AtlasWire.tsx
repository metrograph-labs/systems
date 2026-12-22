/** The page of the wire: one frame between two hosts, with the medium, the two ends and the fault as knobs. */
import { useMemo, useState, type ReactElement } from "react";
import { quantity, valueIn } from "@mark1russell7/quantity";
import { ENDS, LINES, WIRE_DEFAULTS, WIRE_PRESETS, wireOf, type EndName, type Medium, type WireSettings } from "../atlas/wire.ts";
import AtlasStage from "./AtlasStage.tsx";
import { AmountKnob, Choice } from "./Knobs.tsx";

const MEDIA: ReadonlyArray<{ readonly id: Medium; readonly label: string }> = [
  { id: "copper", label: "Copper" },
  { id: "fiber", label: "Fiber" },
  { id: "dac", label: "DAC" },
  { id: "radio", label: "Radio" },
];
/** the longest cable of the slider, in metres */
const LONGEST: Readonly<Record<Exclude<Medium, "radio">, number>> = { copper: 100, fiber: 10_000, dac: 7 };
const ERRORS = [null, -9, -7, -5, -4] as const;

/** A list of one end. Six long names have no room in a row of buttons. */
function EndSelect<T extends string>(props: { readonly label: string; readonly value: T; readonly options: ReadonlyArray<{ readonly id: T; readonly label: string }>; readonly onChange: (value: T) => void }): ReactElement {
  return (
    <label className="sy-knob">
      <span>{props.label}</span>
      <select className="at-select" value={props.value} onChange={(event) => props.onChange(event.target.value as T)}>
        {props.options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export default function AtlasWire(props: { readonly start?: Partial<WireSettings> }): ReactElement {
  const [settings, setSettings] = useState<WireSettings>({ ...WIRE_DEFAULTS, ...props.start });
  const [preset, setPreset] = useState<string | null>(props.start === undefined ? "copper" : null);
  const { scene, story } = useMemo(() => wireOf(settings), [settings]);
  const change = (next: Partial<WireSettings>): void => {
    setSettings({ ...settings, ...next });
    setPreset(null);
  };
  const setMedium = (medium: Medium): void => {
    if (medium !== "fiber" && medium !== "dac") return change({ medium, metres: medium === "copper" ? Math.min(settings.metres, LONGEST.copper) : settings.metres });
    // a DAC does not carry each line code of a fiber
    const known = LINES[medium].includes(settings.lineA) && LINES[medium].includes(settings.lineB);
    return change({ medium, metres: Math.min(settings.metres, LONGEST[medium]), ...(known ? {} : { lineA: LINES[medium][0]!, lineB: LINES[medium][0]! }) });
  };
  const ends = (Object.keys(ENDS) as EndName[]).map((id) => ({ id, label: ENDS[id].label }));
  const { medium } = settings;
  return (
    <AtlasStage
      question="How does one frame go on a wire?"
      scene={scene}
      story={story}
      first="medium"
      presets={WIRE_PRESETS.map((each) => (
        <button
          key={each.id}
          type="button"
          className="sy-button"
          aria-pressed={preset === each.id}
          onClick={() => {
            setSettings({ ...WIRE_DEFAULTS, ...each.settings });
            setPreset(each.id);
          }}
        >
          {each.label}
        </button>
      ))}
      controls={
        <div className="sy-knobs">
          <Choice label="Medium" name="Medium" options={MEDIA} value={medium} onChange={setMedium} />
          {medium === "radio" ? null : (
            <>
              {medium === "copper" ? (
                <>
                  <EndSelect label="The end at the left" value={settings.endA} options={ends} onChange={(endA) => change({ endA })} />
                  <EndSelect label="The end at the right" value={settings.endB} options={ends} onChange={(endB) => change({ endB })} />
                </>
              ) : (
                <>
                  <EndSelect label="The module at the left" value={settings.lineA} options={LINES[medium].map((id) => ({ id, label: id }))} onChange={(lineA) => change({ lineA })} />
                  <EndSelect label="The module at the right" value={settings.lineB} options={LINES[medium].map((id) => ({ id, label: id }))} onChange={(lineB) => change({ lineB })} />
                </>
              )}
              <AmountKnob label="Length of the cable" value={quantity(settings.metres, "m")} unit="m" min={1} max={LONGEST[medium]} onChange={(metres) => change({ metres: valueIn(metres, "m") })} />
              <AmountKnob label="Length of the frame" value={quantity(settings.frame, "B")} unit="B" min={60} max={9014} step={1} onChange={(frame) => change({ frame: valueIn(frame, "B") })} />
              <Choice
                label="Wrong bits on the line"
                name="Wrong bits on the line"
                options={ERRORS.map((power) => ({ id: power === null ? "none" : String(power), label: power === null ? "None" : `1 in 10^${-power}` }))}
                value={settings.errors === null ? "none" : String(settings.errors)}
                onChange={(id) => change({ errors: id === "none" ? null : Number(id) })}
              />
              <Choice
                label="Fault"
                name="Fault"
                options={[
                  { id: "none", label: "None" },
                  { id: "cut", label: "A cut" },
                  { id: "flap", label: "A flap" },
                ]}
                value={settings.fault}
                onChange={(fault) => change({ fault: fault as WireSettings["fault"] })}
              />
            </>
          )}
        </div>
      }
    />
  );
}
