/** The gauge of the coverage of the atlas, and the list of its gaps. The site renders it to HTML when it builds. */
import type { ReactElement } from "react";
import { GAUGE, GAUGE_NAMES, KNOWN_GAPS, gaugeRows, gaugeTotals } from "../atlas/gauge.ts";

export default function AtlasGauge(): ReactElement {
  const rows = gaugeRows(GAUGE);
  const gaps = Object.entries(KNOWN_GAPS);
  return (
    <div className="not-content">
      <ul className="at-gauge" aria-label="The coverage of the atlas">
        {gaugeTotals(rows).map(({ group, shown, all }) => (
          <li key={group}>
            <span>
              {GAUGE_NAMES[group]}: <strong>{shown}</strong> of {all}
            </span>
            <meter min={0} max={all} value={shown} aria-label={GAUGE_NAMES[group]} />
          </li>
        ))}
      </ul>
      {gaps.length === 0 ? (
        <p>The atlas has no gap.</p>
      ) : (
        <details>
          <summary>The gaps: {gaps.length}</summary>
          <ul>
            {gaps.map(([gap, reason]) => (
              <li key={gap}>
                <strong>{gap}</strong>: {reason}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
