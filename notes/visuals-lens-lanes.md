# A proposal for the lanes view of `@mark1russell7/visuals`

This note is a draft. Nobody sent it to the other repository.

The entry `/lens` of version 0.7.2 has the view `createLensLanes`. The pages `lab/path` and `atlas/parts` of this site draw the same lanes with their own `Timeline` (`packages/site/src/components/Lens.tsx`). The site can use the shared view when it has these two parts.

## 1. A server render

The view draws into an element of a browser. The site makes its HTML at build time, and a reader without scripts also sees the drawing. The test of the drawn bands also reads that HTML.

```ts
/** The drawing of the lanes as SVG text, at one width. It uses no browser. */
export declare function lensLanesPicture(options: LensLanesPictureOptions): string;

export interface LensLanesPictureOptions extends Pick<LensLanesOptions, "label" | "lanes" | "names" | "fault" | "scale" | "least" | "time" | "words"> {
  /** the width of the drawing, in CSS pixels */
  readonly width: number;
  readonly groups?: readonly LensLanesGroup[] | undefined;
}
```

Each band has a `title` with its lane and its two ends. A test can then read the band and its place.

## 2. Groups of lanes

The whole path has five stages. The site puts a name above the first lane of each stage and a dashed line at its start.

```ts
/** A run of lanes with one name, for example a stage of `sequence`. */
export interface LensLanesGroup {
  readonly id: string;
  readonly title: string;
  /** the ids of the lanes, in their order */
  readonly lanes: readonly string[];
  /** the start of the group on the axis, or null when the story ends before it */
  readonly start: Quantity | null;
}
```

`LensLanesOptions` gets the same optional field `groups`. A view with no groups does not change, thus this is a compatible feature.

## The gate of the move

`packages/site/src/components/DrawnBands.test.tsx` compares each drawn band with the laws of `@mark1russell7/algebra`. It must stay green when the site changes to the shared view.
