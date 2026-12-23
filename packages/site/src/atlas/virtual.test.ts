import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CATALOG } from "./catalog.ts";
import { DATAPLANES, dataplaneOf } from "./dataplane.ts";
import { FAILOVER_DEFAULTS, FAILOVER_PRESETS, failoverOf, lostPackets, type FailoverSettings } from "./failover.ts";
import { FLOW_DEFAULTS, FLOW_PRESETS, flowOf, type FlowSettings } from "./flows.ts";
import { GUEST_PATHS, guestCounts, guestOf } from "./guest.ts";
import { sceneProblems, type Scene } from "./scene.ts";
import { nodesOf, storyProblems, type Story } from "./story.ts";

const problems = ({ scene, story }: { readonly scene: Scene; readonly story: Story }): string[] => [...sceneProblems(scene, CATALOG), ...storyProblems(story, scene)];
/** The nodes that a story does not touch. */
const unused = ({ scene, story }: { readonly scene: Scene; readonly story: Story }): string[] => {
  const seen = new Set(story.hops.flatMap(nodesOf));
  return scene.nodes.map((node) => node.id).filter((id) => !seen.has(id));
};
const DIRECTIONS = ["send", "receive"] as const;

describe("the paths of a guest", () => {
  it.each(GUEST_PATHS.flatMap(({ id }) => DIRECTIONS.map((direction) => [id, direction] as const)))("%s, %s: the frame goes from one end to the other end", (path, direction) => {
    const { scene, story } = guestOf({ path, direction });
    expect(problems({ scene, story })).toEqual([]);
    const ends = [story.hops[0]!.from, story.hops.at(-1)!.to];
    expect(ends).toEqual(direction === "send" ? ["guest-stack", "cable"] : ["cable", "guest-stack"]);
  });

  it("touches each part of the scene in one of the two directions", () => {
    for (const { id } of GUEST_PATHS) {
      const [send, receive] = DIRECTIONS.map((direction) => unused(guestOf({ path: id, direction })));
      expect(send!.filter((node) => receive!.includes(node))).toEqual([]);
    }
  });

  it("counts the copies and the stops of each path", () => {
    const counts = GUEST_PATHS.map(({ id }) => DIRECTIONS.map((direction) => Object.values(guestCounts({ path: id, direction }))));
    expect(counts).toEqual([
      [[1, 1, true], [2, 0, true]],
      [[1, 1, true], [1, 0, true]],
      [[1, 0, false], [1, 0, false]],
      [[0, 0, false], [0, 0, false]],
    ]);
    expect(guestOf({ path: "qemu", direction: "receive" }).story.headline).toBe("The host copies the frame 2 times, and the guest stops no time for it. The filters of the host see the frame.");
  });
});

describe("the fallback of the hypervisor", () => {
  const of = (id: string): ReturnType<typeof failoverOf> => failoverOf({ ...FAILOVER_DEFAULTS, ...FAILOVER_PRESETS.find((each) => each.id === id)!.settings });
  const labels = (id: string): string[] => of(id).story.hops.flatMap((hop) => (hop.verdict === "lost" ? [hop.to] : []));

  it("loses the receive of a migration, and the two directions of a reset", () => {
    expect(of("migration").story.headline).toContain("loses 0 packets that it sends and 500 packets that it receives");
    expect(labels("migration")).toEqual(["vf"]);
    expect(of("reset").story.headline).toContain("loses 2,000 packets that it sends and 2,000 packets that it receives");
    expect(labels("reset")).toEqual(["vf-driver", "vf"]);
    expect(labels("standby")).toEqual([]);
    expect(of("standby").scene.nodes.find((node) => node.id === "failover")?.state).toBe("standby");
    expect(of("back").scene.nodes.find((node) => node.id === "vf")?.state).toBe("up");
  });

  it("has a scene and a story with no problem at each time, and loses a packet only while the function is away", () => {
    const each: fc.Arbitrary<FailoverSettings> = fc.record({ away: fc.integer({ min: 100, max: 5000 }), notice: fc.nat(6000), move: fc.nat(6000), rate: fc.nat(1000), moment: fc.nat(15_000) });
    fc.assert(
      fc.property(each, (settings) => {
        const result = failoverOf(settings);
        expect(problems(result)).toEqual([]);
        const lost = result.story.hops.filter((hop) => hop.verdict === "lost");
        if (lost.length > 0) expect(result.scene.nodes.find((node) => node.id === "vf")?.state).toBe("away");
        expect(lostPackets(result.times.send, settings.rate)).toBe(Math.round((Math.min(settings.notice, settings.away) * settings.rate) / 1000));
      }),
      { seed: 160 },
    );
  });
});

describe("the flows of a card", () => {
  const of = (id: string): ReturnType<typeof flowOf> => flowOf({ ...FLOW_DEFAULTS, ...FLOW_PRESETS.find((each) => each.id === id)!.settings });

  it("shows the reason of each preset", () => {
    expect(FLOW_PRESETS.map(({ id }) => of(id).packet.reason)).toEqual(["first", "hit", "installing", "full", "first"]);
    // three packets of each flow come in the first 250 µs
    expect(of("first").story.headline).toContain("In all, the card does 72 of 96 packets.");
    expect(of("full").story.headline).toContain("The table has no room for 6 of 12 flows.");
    expect(of("later").story.hops.map((hop) => hop.to)).toEqual(["flow-table", "vf", "guest-stack"]);
    expect(of("first").story.hops.filter((hop) => hop.token === "descriptor")).toHaveLength(1);
    expect(of("installing").story.hops.filter((hop) => hop.token === "descriptor")).toHaveLength(0);
    expect(of("dpu").story.hops.flatMap((hop) => hop.via ?? [])).toEqual(["card-cores", "representor", "card-cores", "card-cores"]);
  });

  it("has a scene and a story with no problem for all settings", () => {
    const each: fc.Arbitrary<FlowSettings> = fc.record({ slow: fc.constantFrom("host" as const, "card" as const), flows: fc.integer({ min: 1, max: 24 }), packets: fc.integer({ min: 1, max: 20 }), gap: fc.integer({ min: 1, max: 5000 }), capacity: fc.nat(64), install: fc.nat(5000), idle: fc.integer({ min: 1, max: 10_000 }), flow: fc.integer({ min: 1, max: 30 }), packet: fc.integer({ min: 1, max: 30 }) });
    fc.assert(
      fc.property(each, (settings) => {
        const result = flowOf(settings);
        expect(problems(result)).toEqual([]);
        expect(result.packet.flow).toBe(String(Math.min(settings.flow, settings.flows)));
      }),
      { seed: 160 },
    );
  });
});

describe("the dataplane of a node", () => {
  it.each(DATAPLANES.flatMap((dataplane) => (["packet", "probe"] as const).map((event) => [dataplane, event] as const)))("%s, %s: has no problem", (dataplane, event) => {
    const { scene, story } = dataplaneOf({ dataplane, event });
    expect(problems({ scene, story })).toEqual([]);
    expect(story.hops.at(-1)!.to).toBe(event === "packet" ? "nic" : scene.nodes.find((node) => ["ruleset", "ipvs", "ebpf-map"].includes(node.part))!.id);
  });

  it("uses NAT for the modes of kube-proxy with rules, and not for Cilium", () => {
    const nat = DATAPLANES.filter((dataplane) => dataplaneOf({ dataplane, event: "packet" }).story.hops.some((hop) => hop.to === "nat"));
    expect(nat).toEqual(["iptables", "nftables"]);
  });
});
