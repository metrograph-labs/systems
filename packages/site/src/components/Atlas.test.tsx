import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { PART_GLYPHS } from "@mark1russell7/visuals/capacity";
import { describe, expect, it } from "vitest";
import { CATALOG } from "../atlas/catalog.ts";
import { CELLS } from "../atlas/cells.ts";
import { HOST_DEFAULTS, hostOf, trainOf } from "../atlas/host.ts";
import { FAILOVER_DEFAULTS, failoverTimes } from "../atlas/failover.ts";
import { FLOW_DEFAULTS, chosenPacket, flowsOf } from "../atlas/flows.ts";
import { KERNEL_DEFAULTS, hostById, kernelPath } from "../atlas/kernel.ts";
import { REQUEST_SCENE, REQUEST_STORY } from "../atlas/request.ts";
import { SAMPLE_CLUSTER, SAMPLE_HOST } from "../atlas/samples/host.ts";
import { clusterView, readClusterText } from "../atlas/real.ts";
import { LINK_STYLES, chipOf, marksOf, nodeLabel, tokensOf } from "../atlas/marks.ts";
import { partOf, sceneProblems, withFault, type Scene } from "../atlas/scene.ts";
import { SCENES } from "../atlas/scenes.ts";
import { LEVEL_RECORDS, levelRecordsOf } from "../atlas/level-records.ts";
import { LEVEL_DEFAULTS, LEVEL_VIEWS, LEVEL_VISUALS, levelLanes } from "../atlas/levels.ts";
import { LEVELS } from "../atlas/part.ts";
import { controlsOf } from "../model/lens.ts";
import AtlasCatalog from "./AtlasCatalog.tsx";
import AtlasGauge from "./AtlasGauge.tsx";
import AtlasCellsStage, { AtlasIdeas, CellRecord, medianText, plotOf } from "./AtlasCells.tsx";
import AtlasHost, { AtlasMemory, RingChart } from "./AtlasHost.tsx";
import AtlasIndex from "./AtlasIndex.tsx";
import { LevelsTable, Sources } from "./AtlasLevels.tsx";
import AtlasKernel, { AtlasConnect, RuleTable } from "./AtlasKernel.tsx";
import AtlasNics from "./AtlasNics.tsx";
import AtlasReal, { RealCluster, RealHost } from "./AtlasReal.tsx";
import AtlasStack, { STACK_LINES } from "./AtlasStack.tsx";
import AtlasStage, { HopTable, PartCard, SceneDrawing } from "./AtlasStage.tsx";
import { AtlasDataplane, AtlasFailover, AtlasFlows, AtlasGuest, FlowChart, GuestTable, SpanChart } from "./AtlasVirtual.tsx";
import AtlasWire from "./AtlasWire.tsx";

const count = (html: string, text: string): number => html.split(text).length - 1;
const drawing = (progress: number, scene = REQUEST_SCENE, story = REQUEST_STORY, width = 640): string =>
  renderToStaticMarkup(<SceneDrawing scene={scene} tokens={tokensOf(marksOf(scene, CATALOG, 720), story, "steps")} progress={progress} width={width} selected="nic" select={() => undefined} label="the scene" />);
const still = (scene: Scene, width = 640): string => renderToStaticMarkup(<SceneDrawing scene={scene} tokens={[]} progress={0} width={width} selected={null} select={() => undefined} label="the scene" />);
/** The names that the marks of a drawing show. */
const namesOf = (html: string): string[] => [...html.matchAll(/ font-size="13">([^<]*)<\/text>/g)].map(([, name]) => name!);

describe("the drawing of a scene", () => {
  it("has one mark for each node and one line for each link", () => {
    const html = drawing(1);
    expect(count(html, 'class="at-mark"')).toBe(REQUEST_SCENE.nodes.length);
    expect(count(html, 'class="at-link"')).toBe(REQUEST_SCENE.links.length);
    // the flat view and the 3D stage take the style of a link from one table, and the sheet has a rule for each broken line
    for (const { kind } of REQUEST_SCENE.links) expect(html).toContain(`data-kind="${kind}" data-style="${LINK_STYLES[kind]}"`);
    const sheet = readFileSync(new URL("../styles/atlas.css", import.meta.url), "utf8");
    expect(Object.values(LINK_STYLES).filter((style) => style !== "solid" && !sheet.includes(`.at-link[data-style="${style}"]`))).toEqual([]);
    expect(html.match(/aria-label="[^"]+: [^"]+"/g)?.length).toBeGreaterThanOrEqual(REQUEST_SCENE.nodes.length);
  });

  it("stays in the place of the stacked view until the stage is open", () => {
    const marks = marksOf(REQUEST_SCENE, CATALOG, 720);
    const html = renderToStaticMarkup(<AtlasStack scene={REQUEST_SCENE} marks={marks} tokens={[]} progress={1} selected="nic" select={() => undefined} label="the scene" flat={<p>the flat view</p>} />);
    expect(html).toContain("the flat view");
    expect(html).toContain(STACK_LINES.loads);
    expect(html).toContain('data-state="loads"');
  });

  it("shows the token on its hop, and lights the parts behind it", () => {
    const html = drawing(0.3);
    // the shared drawing makes the tokens: its sign, its color and its title
    expect(count(html, 'data-token="moves"')).toBe(1);
    expect(html).toMatch(/<title>The kernel looks for the route of the destination: \d+%\. A [a-z ]+\.<\/title><circle data-sign="disc"[^>]* fill="var\(--[a-z0-9-]+\)"/);
    // the program, the socket and TCP
    expect(count(html, 'data-lit="true"')).toBe(3);
    expect(count(drawing(1), "data-token=")).toBe(0);
    expect(count(drawing(1), 'data-lit="true"')).toBe(9);
  });

  it("marks a cut link and the state of a part", () => {
    const html = drawing(1, withFault(REQUEST_SCENE, { states: { cable: "cut" }, cuts: [["nic", "cable"]] }));
    expect(count(html, 'data-cut="true"')).toBe(1);
    expect(count(html, 'class="at-cut"')).toBe(1);
    expect(html).toContain('aria-label="Copper, A copper cable: cut"');
    expect(html).toContain("<title>Copper: cut. A copper cable.</title>");
  });

  it("starts the label of a part with the text that its mark shows, also for a long name", () => {
    const [node] = REQUEST_SCENE.nodes;
    const pod = { ...node!, label: "coredns-7db6d8ff4d-abcde" };
    expect(chipOf(CATALOG, pod).label).toBe("coredns…abcde");
    expect(nodeLabel(CATALOG, pod)).toMatch(/^coredns…abcde, coredns-7db6d8ff4d-abcde: /);
    for (const each of [pod, ...SCENES.flatMap((scene) => scene.nodes)]) expect(nodeLabel(CATALOG, each).startsWith(chipOf(CATALOG, each).label)).toBe(true);
  });

  it("draws each part with the glyph and the sign of the shared mark", () => {
    const html = drawing(1);
    for (const node of REQUEST_SCENE.nodes) {
      const { shape } = partOf(CATALOG, node);
      expect(html).toContain(`<path data-glyph="${shape}" d="${PART_GLYPHS[shape]}"`);
    }
    // an idle part has a ring and long dashes, thus a reader needs no color
    const [idle] = SCENES.flatMap((scene) => scene.nodes.flatMap((node) => (node.state === "idle" ? [{ ...scene, nodes: [node], links: [] }] : [])));
    const mark = still(idle!);
    expect(mark).toContain('data-tone="idle"');
    expect(mark).toContain('data-sign="ring"');
    expect(mark).toMatch(/<rect [^>]*stroke-dasharray="8 4"/);
  });

  it.each([288, 358, 640, 1100])("shows the full name of each part at a width of %i px", (width) => {
    // the shared mark makes a long name shorter, and then two parts can show one name
    const cut = [REQUEST_SCENE, ...SCENES].flatMap((scene) => {
      const names = namesOf(still(scene, width));
      expect(names).toHaveLength(scene.nodes.length);
      return names.filter((name) => name.includes("…"));
    });
    expect(cut).toEqual([]);
  });

  it("shows different names for the pods of one Deployment, and the full name in the title", () => {
    const pods = ["coredns-7db6d8ff4d-abcde", "coredns-7db6d8ff4d-fghij"];
    const { cluster } = readClusterText(JSON.stringify({ items: [{ kind: "Node", metadata: { name: "kind-control-plane" } }, ...pods.map((name) => ({ kind: "Pod", metadata: { name, namespace: "kube-system" } }))] }));
    const { scene } = clusterView(cluster, "kube-system")!;
    for (const width of [288, 640]) {
      const html = still(scene, width);
      expect(namesOf(html)).toEqual(["kind-co…plane", "coredns…abcde", "coredns…fghij"]);
      for (const name of [...pods, "kind-control-plane"]) expect(html).toContain(`, ${name}.</title>`);
    }
  });
});

describe("the card of a part", () => {
  const card = (id: string, node = REQUEST_SCENE.nodes.find((each) => each.part === id) ?? null): string => renderToStaticMarkup(<PartCard id={id} node={node} open={() => undefined} />);

  it("gives the facts with their sources, and the parts inside", () => {
    const html = card("nic");
    expect(html).toContain("man7.org/linux/man-pages/man8/ethtool.8.html");
    expect(html).toContain("The parts inside: A network card");
    expect(html).toContain(">TX ring</button>");
  });

  it("gives the way back from a part inside", () => {
    expect(card("tx-ring")).toContain("The parts that hold this part");
    expect(() => card("no part")).toThrow(RangeError);
  });
});

describe("the pages of the atlas", () => {
  it("show the question, the player and the story as a table", () => {
    const html = renderToStaticMarkup(<AtlasIndex />);
    expect(html).toContain("Which parts does one request go through?");
    expect(html).toContain("Stacked");
    expect(html).toContain("Steps: 8.");
    // a story with no time has no true time
    expect(html).not.toContain("True time");
    const table = renderToStaticMarkup(<HopTable story={REQUEST_STORY} scene={REQUEST_SCENE} />);
    expect(count(table, "<tr>")).toBe(9);
    expect(renderToStaticMarkup(<AtlasStage question="?" scene={{ ...REQUEST_SCENE, kind: "sketch" }} story={REQUEST_STORY} />)).toContain("Sketch, with no law");
  });

  it("show the catalog by level, and the gauge with its gaps", () => {
    expect(count(renderToStaticMarkup(<AtlasCatalog />), "<tr>")).toBeGreaterThan(9);
    const gauge = renderToStaticMarkup(<AtlasGauge />);
    expect(gauge).toContain("Concepts of the glossary");
    expect(gauge).toContain(`Levels with a visual: <strong>${LEVELS.length}</strong> of ${LEVELS.length}`);
    expect(gauge).toContain("The atlas has no gap.");
  });

  it("opens a source with no scheme from the home page, and a web address as it is", () => {
    const html = renderToStaticMarkup(<Sources sources={[{ text: "The cells", href: "results/pg/" }, { text: "The document", href: "https://example.com/a" }, { text: "A book" }]} />);
    expect(html).toContain('<a href="/results/pg/">The cells</a>');
    expect(html).toContain('<a href="https://example.com/a">The document</a>');
    expect(html).not.toContain(">A book</a>");
  });

  it("show each level: a lane with a band, a card with its record, its sources and a knob, and a scene with a part of it", () => {
    const html = renderToStaticMarkup(<AtlasIndex records={LEVEL_RECORDS} />);
    const levels = html.slice(html.indexOf('aria-label="The time of each level"'));
    for (const { title } of LEVELS) {
      expect(levels).toContain(`<title>${title}: `);
      const card = levels.slice(levels.indexOf(`class="rp-card"`)).split("<section").find((part) => part.includes(`aria-label="${title}"`))!;
      expect(card, title).toMatch(/Record: .+Sources: .+ More: /);
      expect(card, title).toMatch(/<input type="range"|aria-pressed/);
      expect(card, title).toContain("Show the parts: ");
    }
    for (const { label, scene } of LEVEL_VIEWS) {
      expect(html).toContain(`>${label}</button>`);
      expect(sceneProblems(scene, CATALOG)).toEqual([]);
    }
    const table = renderToStaticMarkup(<LevelsTable lanes={levelLanes(LEVEL_DEFAULTS, LEVEL_RECORDS)} />);
    expect(count(table, "<tr>")).toBe(LEVELS.length + 1);
    expect(table).toContain("10.502 s (median of 11 runs)");
  });

  it("have one control for each knob of the levels", () => {
    const lenses = LEVEL_VISUALS.map(({ lens }) => lens);
    const controls = [...controlsOf(lenses).values()].flat();
    expect(controls.toSorted()).toEqual([...new Set(lenses.flatMap(({ knobs }) => knobs))].toSorted());
  });

  it("stop at a cell of a level that the file does not have", () => {
    expect(() => levelRecordsOf({ shapes: [], cells: [] })).toThrow(/has no median/);
  });

  it("show one frame on a wire, with the knobs of each medium", () => {
    const copper = renderToStaticMarkup(<AtlasWire />);
    expect(copper).toContain("How does one frame go on a wire?");
    expect(copper).toContain("True time");
    // the two ends, and the wrong bits
    expect(count(copper, "<select")).toBe(3);
    expect(copper).toContain("Fixed: 100 Mbit/s, full");
    expect(renderToStaticMarkup(<AtlasWire start={{ medium: "fiber" }} />)).toContain("The module at the left");
    const radio = renderToStaticMarkup(<AtlasWire start={{ medium: "radio" }} />);
    expect(radio).toContain("Sketch, with no law");
    expect(count(radio, "<select")).toBe(0);
  });

  it("show a row of features for each kind of NIC", () => {
    const html = renderToStaticMarkup(<AtlasNics />);
    expect(count(html, '<th scope="row">')).toBe(12);
    expect(html).toContain("Device below");
  });

  it("show the path in the host, and the ring for a receive only", () => {
    const send = renderToStaticMarkup(<AtlasHost />);
    expect(send).toContain("How does the data of a program get to the card, and back?");
    expect(send).not.toContain("What does the ring do");
    const receive = renderToStaticMarkup(<AtlasHost start={{ direction: "receive", program: 1 }} />);
    expect(receive).toContain("What does the ring do with a train of frames?");
    expect(receive).toContain("Crosses between two NUMA nodes: 2.");
    expect(renderToStaticMarkup(<AtlasMemory />)).toContain("above memory.high");
  });

  it("draw each frame of a train, with its drops and its interrupts", () => {
    const schedule = trainOf({ ...HOST_DEFAULTS, usecs: 50, ring: 16, train: 48 });
    const html = renderToStaticMarkup(<RingChart schedule={schedule} width={600} />);
    const dropped = schedule.outcomes.filter((outcome) => outcome.kind === "dropped").length;
    expect(dropped).toBeGreaterThan(0);
    expect([count(html, 'class="at-ring-frame"'), count(html, 'class="at-ring-drop"'), count(html, 'class="at-ring-irq"')]).toEqual([48 - dropped, dropped, schedule.interrupts.length]);
  });

  it("show the rules of a host, with a result for each rule that the packet met", () => {
    const html = renderToStaticMarkup(<AtlasKernel />);
    expect(html).toContain("Which rules does one packet meet in the kernel?");
    expect(count(html, 'data-met="true"')).toBe(1);
    expect(count(html, 'data-met="passed"')).toBe(5);
    expect(html).not.toContain("The random choice of a pod");
    expect(renderToStaticMarkup(<AtlasKernel start={{ host: "node", protocol: "icmp", destination: "10.96.0.80" }} />)).toContain("The random choice of a pod");
    const plain = hostById("plain");
    expect(renderToStaticMarkup(<RuleTable host={plain} path={kernelPath({ ...KERNEL_DEFAULTS, host: "plain" })} />)).toContain("This host has no rules");
  });

  it("show where a connect stops", () => {
    expect(renderToStaticMarkup(<AtlasConnect />)).toContain("Where can a connect stop?");
    expect(renderToStaticMarkup(<AtlasConnect start={{ waiting: 128, joined: 1, abort: true }} />)).toContain("sends a reset");
  });

  it("compare the paths of a guest", () => {
    expect(renderToStaticMarkup(<AtlasGuest />)).toContain("Who moves the frame of a guest?");
    expect(renderToStaticMarkup(<AtlasGuest start={{ path: "vf" }} />)).toContain("its filters do not operate on it");
    const table = renderToStaticMarkup(<GuestTable path="vf" />);
    expect(count(table, "<tr")).toBe(5);
    expect(count(table, 'data-met="true"')).toBe(1);
  });

  it("show the lost traffic of a failover", () => {
    expect(renderToStaticMarkup(<AtlasFailover start={{ away: 2000 }} />)).toContain("The function is away for 2 s");
    const chart = renderToStaticMarkup(<SpanChart times={failoverTimes(FAILOVER_DEFAULTS)} moment={1020} width={600} />);
    // the orderly send loses nothing, and the receive loses the time of the network
    expect(["primary", "standby", "lost"].map((path) => count(chart, `data-path="${path}"`))).toEqual([4, 2, 1]);
    expect(chart).toContain("The guest receives: lost, for 50 ms");
  });

  it("show each packet of the flows of a card", () => {
    expect(renderToStaticMarkup(<AtlasFlows start={{ slow: "card" }} />)).toContain("Card cores");
    const schedule = flowsOf(FLOW_DEFAULTS);
    const chart = renderToStaticMarkup(<FlowChart schedule={schedule} packet={chosenPacket(FLOW_DEFAULTS, schedule)} width={600} />);
    expect([count(chart, "<circle"), count(chart, 'data-path="slow"'), count(chart, 'data-now="true"')]).toEqual([96, 24, 1]);
  });

  it("show the dataplane of a node", () => {
    expect(renderToStaticMarkup(<AtlasDataplane />)).toContain("nftables");
    expect(renderToStaticMarkup(<AtlasDataplane start={{ dataplane: "cilium", event: "probe" }} />)).toContain("An open connection stays on the pod.");
  });

  it("move a token along each link of a hop with nodes between its ends", () => {
    const { scene, story } = hostOf(HOST_DEFAULTS);
    const doorbell = story.hops.findIndex((hop) => hop.to === "bar");
    const at = (share: number): string => drawing((doorbell + share) / story.hops.length, scene, story);
    const token = (html: string): string => /data-token="moves">.*?cx="([\d.]+)" cy="([\d.]+)"/.exec(html)!.slice(1).join(" ");
    expect(new Set([0.01, 0.49, 0.51, 0.99].map((share) => token(at(share)))).size).toBe(4);
    // the root complex lights at one half of the hop
    expect(count(at(0.51), 'data-lit="true"') - count(at(0.49), 'data-lit="true"')).toBe(1);
  });
});

describe("a narrow screen", () => {
  const PAGES = [<AtlasWire key="copper" />, <AtlasWire key="fiber" start={{ medium: "fiber" }} />, <AtlasHost key="send" />, <AtlasHost key="receive" start={{ direction: "receive" }} />, <AtlasKernel key="kernel" />, <AtlasKernel key="service" start={{ host: "node" }} />, <AtlasConnect key="connect" />, <AtlasGuest key="guest" />, <AtlasFailover key="failover" />, <AtlasFlows key="flows" />, <AtlasDataplane key="dataplane" />, <AtlasCellsStage key="cells" />, <AtlasIdeas key="ideas" />, <AtlasReal key="host" />, <AtlasReal key="cluster" start="cluster" />];

  it("has room for each row of buttons, which does not break into lines", () => {
    // a screen of 360 px leaves 300 px in a frame. A letter of the buttons is 7.8 px wide, and a button has 22 px more
    const wide = PAGES.flatMap((page) => [...renderToStaticMarkup(page).matchAll(/<span class="sy-switch" role="group" aria-label="([^"]+)">(.*?)<\/span>/g)]).flatMap(([, name, buttons]) => {
      const width = [...buttons!.matchAll(/<button[^>]*>([^<]*)</g)].reduce((sum, [, text]) => sum + text!.length * 7.8 + 22, 0);
      return width > 300 ? [`${name}: ${Math.round(width)} px`] : [];
    });
    expect(wide).toEqual([]);
  });

  it("has each table in a box with a fade, a name and a place in the tab order", () => {
    for (const html of [...PAGES, <AtlasNics key="nics" />, <AtlasCatalog key="catalog" />].map((page) => renderToStaticMarkup(page)))
      expect(count(html, '<table class="sy-table')).toBe(html.match(/<div class="sy-scroll at-table scroll-cue not-content" role="region" aria-label="[^"]+" tabindex="0"><table class="sy-table/g)?.length ?? 0);
  });
});

describe("the stage of the cells", () => {
  const timed = CELLS.cells.find((cell) => cell.name === "T01 client idle, blackhole")!;
  const counted = CELLS.cells.find((cell) => cell.unit === "requests")!;

  it("shows the fault alone, and then a cell with its record", () => {
    const alone = renderToStaticMarkup(<AtlasCellsStage />);
    expect(alone).toContain("The fault alone");
    expect(alone).not.toContain("The law and the record");
    const html = renderToStaticMarkup(<AtlasCellsStage fault="blackhole" cell={timed.name} />);
    expect(html).toContain("The law and the record");
    expect(html).toContain(`href="../../${timed.href}"`);
  });

  it("puts the band and each run on one axis of milliseconds", () => {
    const plot = plotOf(timed)!;
    expect(plot.band).toEqual({ low: timed.band![0] * 1000, high: timed.band![1] * 1000 });
    expect(plot.runs).toHaveLength(timed.runs!.length);
    expect(renderToStaticMarkup(<CellRecord cell={timed} />)).toContain("10.996 s to 11.352 s");
  });

  it("does not draw a count as a time", () => {
    expect(counted.runs!.length).toBeGreaterThan(0);
    expect(plotOf(counted)).toBeNull();
    expect(medianText(counted)).toMatch(/ failed requests$/);
  });

  it("marks an idea as a sketch, and says what it needs", () => {
    const html = renderToStaticMarkup(<AtlasIdeas />);
    expect(html).toContain("Sketch, with no law");
    expect(html).toContain("What the idea needs");
  });
});

describe("the page of a real host", () => {
  it("draws the sample first, with its cards and the way of a packet", () => {
    const html = renderToStaticMarkup(<AtlasReal />);
    expect(html).toContain("A packet to the outside goes through br0");
    expect(html).toContain("The cards of this host");
    expect(html).toContain("Which rules does one packet meet in the kernel?");
    // the sample hosts of the other page are not here
    expect(html).not.toContain("A Kubernetes node");
    expect(html).not.toContain("<textarea");
  });

  it("asks for each output, and says where the text goes", () => {
    const html = renderToStaticMarkup(<AtlasReal records="own" />);
    expect(count(html, "<textarea")).toBe(6);
    expect(html).toContain("sends it to no server");
    expect(html).toContain("There is no device and no rule to draw.");
  });

  it("draws one card, the chains, or the devices when the card is gone", () => {
    expect(renderToStaticMarkup(<RealHost texts={SAMPLE_HOST} start="card enp65s0f0" />)).toContain("enp65s0f0 has 16 receive queues and 16 transmit queues.");
    expect(renderToStaticMarkup(<RealHost texts={SAMPLE_HOST} start="chains" />)).toContain("base chains on the hooks");
    expect(renderToStaticMarkup(<RealHost texts={SAMPLE_HOST} start="card eth7" />)).toContain("A packet to the outside goes through br0");
  });

  it("draws a namespace of a cluster, and shows a wrong output as a problem", () => {
    expect(renderToStaticMarkup(<RealCluster text={SAMPLE_CLUSTER} start="kube-system" />)).toContain("The namespace kube-system has");
    expect(renderToStaticMarkup(<RealCluster text="NAME" />)).toContain('role="status"');
  });
});
