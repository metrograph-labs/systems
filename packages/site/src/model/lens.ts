/**
 * The lens contract of the visuals of the site. Its home is `@mark1russell7/visuals/lens`, and this module only gives the names
 * that the site uses. A lens is a set of named knobs, a pure model and its lanes. A lane is one row of a timeline: a verdict, a
 * band, marks, facts and the measured values of cells. The timeline, the player and the cards of the site take lanes. Thus each
 * page of one lens or of many lenses uses the same parts.
 *
 * A knob has one name in all lenses. The knob `rtt` of TCP and the knob `rtt` of a later lens are one
 * value of the settings. Thus a page of many lenses has one control for each knob (`controlsOf`).
 *
 * Each time is a quantity of `@mark1russell7/quantity`, from the start of the story of the page, and
 * each time prints through `say`.
 *
 * A stage is a part of one story: its lenses and its exit. `sequence` puts each stage after the exit of
 * the stage before it. Thus a page of one connection, from its port to its request, uses the lenses of
 * each page with no change.
 */
export {
  bandOf,
  controlsOf,
  finite,
  lanesOf,
  memo,
  say,
  sayBand,
  sequence,
  shiftBand,
  shiftExit,
  shiftLane,
} from "@mark1russell7/visuals/lens";
export type {
  Band,
  Exit,
  Fact,
  Lane,
  LaneEvent as Mark,
  LaneNames,
  Lens,
  LensStage as Stage,
  Measured,
  StagedLenses as Staged,
  Verdict,
} from "@mark1russell7/visuals/lens";
