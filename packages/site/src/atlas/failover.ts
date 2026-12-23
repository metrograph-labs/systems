/**
 * A guest with a virtual function and a virtio-net device in one failover device. The function goes away and comes back.
 * The law `failoverSpans` of `@mark1russell7/automata` gives the path of each direction. The delays are settings of the
 * page, because each driver and each network has its own values.
 */
import { failoverSpans, type PathSpan } from "@mark1russell7/automata";
import { quantity } from "@mark1russell7/quantity";
import { say } from "../model/lens.ts";
import type { Scene, SceneLink } from "./scene.ts";
import { inSequence, type Step, type Story } from "./story.ts";

export interface FailoverSettings {
  /** the function is away for this time, in milliseconds */
  readonly away: number;
  /** the guest sees a change of the function after this time, in milliseconds */
  readonly notice: number;
  /** the network sends the frames of the guest to the other path after this time, in milliseconds */
  readonly move: number;
  /** the packets of each direction in one second */
  readonly rate: number;
  /** the time of the two packets of the story, in milliseconds after the start of the page */
  readonly moment: number;
}

/** The function goes away at this time, in milliseconds. */
export const AWAY_AT = 1000;

export const FAILOVER_DEFAULTS: FailoverSettings = { away: 3000, notice: 0, move: 50, rate: 10_000, moment: 1020 };

export const FAILOVER_PRESETS: ReadonlyArray<{ readonly id: string; readonly label: string; readonly settings: Partial<FailoverSettings> }> = [
  { id: "migration", label: "A live migration", settings: {} },
  { id: "reset", label: "A reset of the card", settings: { away: 2000, notice: 200, move: 200, moment: 1100 } },
  { id: "standby", label: "On the standby path", settings: { moment: 2500 } },
  { id: "back", label: "The function is back", settings: { moment: 4500 } },
];

export interface FailoverTimes {
  readonly send: readonly PathSpan[];
  readonly receive: readonly PathSpan[];
  /** the end of the chart, in nanoseconds */
  readonly until: number;
}

const MS = 1_000_000;

/** This function gives the path of the two directions over the time of the page. */
export const failoverTimes = (settings: FailoverSettings): FailoverTimes => {
  const until = (AWAY_AT + settings.away + Math.max(settings.notice, settings.move) + 1000) * MS;
  const changes = [
    { at: AWAY_AT * MS, up: false },
    { at: (AWAY_AT + settings.away) * MS, up: true },
  ];
  return { send: failoverSpans(changes, settings.notice * MS, until), receive: failoverSpans(changes, settings.move * MS, until), until };
};

/** This function gives the packets that one direction loses. */
export const lostPackets = (spans: readonly PathSpan[], rate: number): number => Math.round((spans.filter((span) => span.path === "lost").reduce((sum, span) => sum + span.to - span.from, 0) * rate) / 1e9);

/** This function gives the path at a time in milliseconds. */
export const pathAt = (spans: readonly PathSpan[], moment: number): PathSpan["path"] => (spans.find((span) => moment * MS >= span.from && moment * MS < span.to) ?? spans.at(-1)!).path;

const link = (from: string, to: string, kind: SceneLink["kind"], cut: boolean): SceneLink => ({ from, to, kind, ...(cut ? { cut } : {}) });

/** This function gives the scene, the story and the times of the settings. */
export const failoverOf = (settings: FailoverSettings): { readonly scene: Scene; readonly story: Story; readonly times: FailoverTimes } => {
  const times = failoverTimes(settings);
  const gone = settings.moment >= AWAY_AT && settings.moment < AWAY_AT + settings.away;
  const [send, receive] = [pathAt(times.send, settings.moment), pathAt(times.receive, settings.moment)];
  const standby = send === "standby" || receive === "standby";
  const scene: Scene = {
    id: "failover",
    title: "A guest with a virtual function and a standby path",
    kind: "sample",
    nodes: [
      { id: "guest-stack", part: "guest-stack" },
      { id: "failover", part: "failover", state: send === "standby" ? "standby" : "primary" },
      { id: "vf-driver", part: "vf-driver", state: gone ? "down" : "up" },
      { id: "virtio-driver", part: "virtio-driver", state: standby ? "up" : "idle" },
      { id: "vhost", part: "vhost", state: standby ? "up" : "idle" },
      { id: "vf", part: "vf", state: gone ? "away" : "up" },
      { id: "pf", part: "pf", state: standby ? "up" : "idle" },
      { id: "embedded-switch", part: "embedded-switch" },
      { id: "cable", part: "cable" },
    ],
    links: [
      link("guest-stack", "failover", "call", false),
      link("failover", "vf-driver", "call", gone),
      link("failover", "virtio-driver", "call", false),
      link("vf-driver", "vf", "bus", gone),
      link("virtio-driver", "vhost", "memory", false),
      link("vhost", "pf", "bus", false),
      link("vf", "embedded-switch", "bus", gone),
      link("pf", "embedded-switch", "bus", false),
      link("embedded-switch", "cable", "wire", false),
    ],
  };
  const step = (from: string, to: string, label: string, more: Partial<Step> = {}): Step => ({ token: "packet", from, to, label, takes: 0, ...more });
  const sends: Record<PathSpan["path"], Step[]> = {
    primary: [step("failover", "vf-driver", "The primary device takes the frame."), step("vf-driver", "vf", "The function reads the frame from the memory of the guest."), step("vf", "embedded-switch", "The frame is in the switch of the card."), step("embedded-switch", "cable", "The card sends the frame.")],
    standby: [step("failover", "virtio-driver", "The standby device takes the frame."), step("virtio-driver", "vhost", "The hypervisor copies the frame."), step("vhost", "pf", "The host gives the frame to the physical function."), step("pf", "embedded-switch", "The frame is in the switch of the card."), step("embedded-switch", "cable", "The card sends the frame.")],
    lost: [step("failover", "vf-driver", "The guest does not know yet that the function is away.", { verdict: "lost" })],
  };
  const receives: Record<PathSpan["path"], Step[]> = {
    primary: [step("embedded-switch", "vf", "The switch in the card gives the frame to the function."), step("vf", "vf-driver", "The function writes the frame into the memory of the guest."), step("vf-driver", "failover", "The driver gives the frame to the failover device.")],
    standby: [step("embedded-switch", "pf", "The switch in the card gives the frame to the host."), step("pf", "vhost", "The host gives the frame to the hypervisor."), step("vhost", "virtio-driver", "The hypervisor copies the frame into the guest."), step("virtio-driver", "failover", "The driver gives the frame to the failover device.")],
    lost: [step("embedded-switch", "vf", "The frames of the guest still go to the function, and it is away.", { verdict: "lost" })],
  };
  const steps = [
    step("guest-stack", "failover", "The guest sends one frame."),
    ...sends[send],
    step("cable", "embedded-switch", "One frame for the guest comes from the wire."),
    ...receives[receive],
    ...(receive === "lost" ? [] : [step("failover", "guest-stack", "The stack of the guest gets the frame.")]),
  ];
  const lost = [lostPackets(times.send, settings.rate), lostPackets(times.receive, settings.rate)].map((count) => count.toLocaleString("en-US"));
  return {
    scene,
    story: { headline: `The function is away for ${say(quantity(settings.away, "ms"))}. The guest loses ${lost[0]} packets that it sends and ${lost[1]} packets that it receives. The other packets take the standby path.`, hops: inSequence(steps) },
    times,
  };
};
