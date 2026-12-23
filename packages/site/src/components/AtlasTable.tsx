/** The box of an atlas table. On a narrow screen the table scrolls in its box, and a fade shows that it has more. */
import type { ReactElement, ReactNode } from "react";

/** This component gives a box that a keyboard can also scroll. The label names the box for a screen reader. */
export default function AtlasTable(props: { readonly label: string; readonly children: ReactNode }): ReactElement {
  return (
    <div className="sy-scroll at-table scroll-cue not-content" role="region" aria-label={props.label} tabIndex={0}>
      {props.children}
    </div>
  );
}
