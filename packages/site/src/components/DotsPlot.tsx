/**
 * The dot plot of the site: rows of counted runs on one axis. The dot plot of `@mark1russell7/visuals` gives
 * the place of each part and the dot that is nearest to a pointer. This component draws these places.
 *
 * The site draws them itself for three reasons. The build renders each chart to HTML. A dot can be a link.
 * A run out of its band has a cross, thus it does not depend on color alone.
 */
import { DOTS_SIZES, dotAt, dotsPicture, type DotsAxisOptions, type DotsItem, type DotsRow } from "@mark1russell7/visuals/charts/dots";
import { useState, type MouseEvent, type PointerEvent, type ReactElement } from "react";
import { useWidth } from "./Strip.tsx";

/** One row of the plot: a row of the dot plot of visuals, with the look of its band. */
export interface PlotRow extends DotsRow {
  readonly name: string;
  /** The class of the band. The default is the grey band of the rows. */
  readonly bandClass?: string;
  /** The ends of the band that have a line. The default is none. */
  readonly edges?: "both" | "high";
  /** With `true`, the note tells about a run out of its band. */
  readonly alarm?: boolean;
}

/** One dot of the plot: a dot of the dot plot of visuals, with its texts. */
export interface PlotDot extends DotsItem {
  readonly key: string;
  /** The first line of the tooltip. */
  readonly title: string;
  /** The second line of the tooltip. */
  readonly text: string;
  /** The address that the dot links to. */
  readonly href?: string;
  /** With `true`, the dot is a run out of its band. */
  readonly miss?: boolean;
}

/** The data of the plot, and the ends of its axis. */
export interface PlotData {
  readonly rows: readonly PlotRow[];
  readonly dots: readonly PlotDot[];
  readonly values: DotsAxisOptions["values"];
}

/** The radius of a run out of its band, in pixels. */
const MISS = 6;

/** This component draws the dot plot. `format` writes a tick of the axis, and `label` tells a screen reader what the chart holds. */
export function DotsPlot(props: PlotData & { readonly format: (value: number) => string; readonly label: string; readonly className?: string; readonly hint?: string }): ReactElement {
  const [ref, width] = useWidth();
  const [active, setActive] = useState<number | undefined>(undefined);
  const { rows, dots, values, format, label } = props;
  const picture = dotsPicture({ rows, dots }, width, { values, format });
  const { plot } = picture;
  const right = plot.x + plot.w;
  const axis = plot.y + plot.h;

  const pointAt = (event: PointerEvent<SVGSVGElement> | MouseEvent<SVGSVGElement>): number | undefined => {
    const box = event.currentTarget.getBoundingClientRect();
    const scale = width / box.width;
    return dotAt(picture, { x: (event.clientX - box.left) * scale, y: (event.clientY - box.top) * scale });
  };
  const onMove = (event: PointerEvent<SVGSVGElement>): void => {
    if (event.pointerType === "mouse") setActive(pointAt(event));
  };
  // A tap shows the run first, and a second tap on the same dot follows its link. A mouse goes at once, because the pointer showed the run.
  const onClick = (event: MouseEvent<SVGSVGElement>): void => {
    if (event.detail === 0) return;
    const at = pointAt(event);
    const onLink = (event.target as Element).closest("a") !== null;
    if (onLink && at !== undefined && at === active) return;
    if (onLink) event.preventDefault();
    setActive(at);
  };

  const target = active === undefined ? undefined : dots[active];
  const place = active === undefined ? undefined : picture.dots[active];
  const margin = Math.min(114, width / 2);
  return (
    <div ref={ref} className={props.className === undefined ? "sy-strip" : `sy-strip ${props.className}`} onBlur={() => setActive(undefined)}>
      <svg width={width} height={picture.height} viewBox={`0 0 ${width} ${picture.height}`} role="group" aria-label={label} onPointerMove={onMove} onPointerLeave={() => setActive(undefined)} onClick={onClick}>
        {picture.rows.map(({ band, box }, n) => {
          if (band === undefined) return null;
          const { name, bandClass = "sy-rows-band", edges } = rows[n]!;
          return (
            <g key={name} className={bandClass}>
              <rect x={band.from} y={box.y} width={Math.max(band.to - band.from, 1)} height={box.h} />
              {edges === "both" ? <line x1={band.from} x2={band.from} y1={box.y} y2={box.y + box.h} /> : null}
              {edges === undefined ? null : <line x1={band.to} x2={band.to} y1={box.y} y2={box.y + box.h} />}
            </g>
          );
        })}
        {picture.ticks.map((tick) => (
          <line key={tick.value} className="sy-grid" x1={tick.at} x2={tick.at} y1={DOTS_SIZES.head - 4} y2={axis} />
        ))}
        {picture.rows.map(({ box, median, mark }, n) => {
          const { name, note, alarm } = rows[n]!;
          return (
            <g key={name}>
              <text className="sy-rows-name" x={plot.x} y={box.y - 6}>
                {name}
              </text>
              {note === undefined ? null : (
                <text className={alarm === true ? "sy-rows-alarm" : undefined} x={right} y={box.y - 6} textAnchor="end">
                  {note}
                </text>
              )}
              {median === undefined ? null : <line className="sy-median" x1={median} x2={median} y1={box.y} y2={box.y + box.h} />}
              {mark === undefined ? null : <line className="sy-rows-mark" x1={mark} x2={mark} y1={box.y} y2={box.y + box.h} />}
            </g>
          );
        })}
        {dots.map((dot, n) => {
          const { x, y } = picture.dots[n]!;
          const name = `${dot.title}. ${dot.text}`;
          const look = dot.open === true ? "sy-run-hollow" : "sy-run";
          if (dot.href === undefined) return <circle key={dot.key} className={look} cx={x} cy={y} r={DOTS_SIZES.dot} tabIndex={0} role="img" aria-label={name} onFocus={() => setActive(n)} />;
          return (
            <a key={dot.key} href={dot.href} aria-label={name} onFocus={() => setActive(n)}>
              {dot.miss === true ? <Miss x={x} y={y} /> : <circle className={look} cx={x} cy={y} r={DOTS_SIZES.dot} />}
            </a>
          );
        })}
        <line className="sy-axis-line" x1={plot.x} x2={right} y1={axis} y2={axis} />
        {picture.ticks.map((tick) => (
          <g key={tick.value} className="sy-tick">
            <line x1={tick.at} x2={tick.at} y1={axis} y2={axis + 4} />
          </g>
        ))}
        {picture.ticks.map((tick) => (
          <text key={tick.value} x={tick.at} y={axis + 16} textAnchor={tick.align}>
            {tick.text}
          </text>
        ))}
        {target === undefined || place === undefined ? null : <circle className="sy-focus" cx={place.x} cy={place.y} r={(target.miss === true ? MISS : DOTS_SIZES.dot) + 3} />}
      </svg>
      {target === undefined || place === undefined ? null : (
        <div className="sy-tip" style={{ left: Math.min(width - margin, Math.max(margin, place.x)), top: Math.max(0, place.y - 12) }}>
          <strong>{target.title}</strong>
          <span>{target.text}</span>
          {props.hint === undefined ? null : <span className="sy-muted">{props.hint}</span>}
        </div>
      )}
      <p className="sr-only" aria-live="polite">
        {target === undefined ? "" : `${target.title}. ${target.text}`}
      </p>
    </div>
  );
}

/** This component draws the mark of a run out of its band: a red disc with a cross. */
export function Miss(props: { readonly x: number; readonly y: number }): ReactElement {
  const { x, y } = props;
  return (
    <g className="sy-stall-miss">
      <circle cx={x} cy={y} r={MISS} />
      <path d={`M${x - 2.5} ${y - 2.5}l5 5M${x + 2.5} ${y - 2.5}l-5 5`} />
    </g>
  );
}
