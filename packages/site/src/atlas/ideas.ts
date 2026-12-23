/** The ideas of the roadmap as sketches. A sketch is a composition of part records with no law, and the page marks it. An idea leaves this list when a cell or a law has its place. */
import type { Scene } from "./scene.ts";
import { inSequence, type Step, type Story } from "./story.ts";

export interface Idea {
  readonly id: string;
  readonly label: string;
  /** the question that the idea asks */
  readonly question: string;
  /** what the idea needs before it can be a cell */
  readonly needs: string;
  readonly scene: Scene;
  readonly story: Story;
}

const step = (token: Step["token"], from: string, to: string, label: string, verdict?: string): Step => ({ token, from, to, label, takes: 0, ...(verdict === undefined ? {} : { verdict }) });

export const IDEAS: readonly Idea[] = [
  {
    id: "card-update",
    label: "A firmware update of a card",
    question: "What does a guest lose while the firmware of its card changes?",
    needs: "A real card with virtual functions. The runners of the cloud have no physical card.",
    scene: {
      id: "idea-card-update",
      title: "A firmware update of a card with virtual functions",
      kind: "sketch",
      nodes: [
        { id: "guest-stack", part: "guest-stack", side: "a" },
        { id: "vf-driver", part: "vf-driver", side: "a", state: "down" },
        { id: "injector", part: "injector", label: "Update tool", side: "b" },
        { id: "vf", part: "vf", side: "a", state: "away" },
        { id: "pf", part: "pf", side: "b" },
        { id: "embedded-switch", part: "embedded-switch" },
        { id: "cable", part: "cable" },
      ],
      links: [
        { from: "guest-stack", to: "vf-driver", kind: "call" },
        { from: "injector", to: "pf", kind: "bus" },
        { from: "vf-driver", to: "vf", kind: "bus", cut: true },
        { from: "vf", to: "embedded-switch", kind: "bus" },
        { from: "pf", to: "embedded-switch", kind: "bus" },
        { from: "embedded-switch", to: "cable", kind: "wire" },
      ],
    },
    story: {
      headline: "The card starts again with its new firmware, and its functions go away for a time.",
      hops: inSequence([
        step("call", "injector", "pf", "The tool writes the new firmware and resets the card."),
        step("packet", "guest-stack", "vf-driver", "The guest sends a frame."),
        step("descriptor", "vf-driver", "vf", "The function does not answer.", "lost"),
        step("symbols", "cable", "embedded-switch", "The link can go down too. No run of this repository measured it.", "unknown"),
      ]),
    },
  },
  {
    id: "vendor-router",
    label: "A router of a vendor",
    question: "Does a router of a vendor find a silent neighbour at the same time as Linux?",
    needs: "The image of a vendor and its license, and a machine that can start a VM for each router.",
    scene: {
      id: "idea-vendor-router",
      title: "A router of a vendor beside a router of Linux",
      kind: "sketch",
      nodes: [
        { id: "client", part: "program", label: "Client", side: "a" },
        { id: "server", part: "server", side: "b" },
        { id: "a-dev", part: "veth", side: "a" },
        { id: "b-dev", part: "veth", side: "b" },
        { id: "leaf", part: "router", label: "Linux router" },
        { id: "vendor", part: "router", label: "Vendor router", state: "silent" },
        { id: "other", part: "router", label: "Second path" },
      ],
      links: [
        { from: "client", to: "a-dev", kind: "call" },
        { from: "a-dev", to: "leaf", kind: "wire" },
        { from: "leaf", to: "vendor", kind: "wire" },
        { from: "vendor", to: "b-dev", kind: "wire" },
        { from: "leaf", to: "other", kind: "wire" },
        { from: "other", to: "b-dev", kind: "wire" },
        { from: "b-dev", to: "server", kind: "call" },
      ],
    },
    story: {
      headline: "The two routers have different default timers. The cells of the fabric can compare them.",
      hops: inSequence([
        step("packet", "client", "a-dev", "The client sends a segment."),
        step("packet", "a-dev", "leaf", "The segment gets to the first router."),
        step("packet", "leaf", "vendor", "The router of the vendor is silent.", "lost"),
        step("call", "leaf", "leaf", "The first router waits for the timer of its neighbour.", "timer"),
        step("packet", "leaf", "other", "The routes move, and the next segment takes the second path."),
      ]),
    },
  },
];
