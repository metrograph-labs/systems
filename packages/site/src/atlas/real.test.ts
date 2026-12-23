import { describe, expect, it } from "vitest";
import { CATALOG } from "./catalog.ts";
import { KERNEL_DEFAULTS, kernelPath, type KernelSettings } from "./kernel.ts";
import { pciSlot, readCardSettings, readLinks, readPci, readRoutes, readSysNet } from "./read/host.ts";
import { jsonValues } from "./read/json.ts";
import { cardView, cardsOf, chainsView, clusterView, devicesView, kernelHostOf, readClusterText, readHost, spacesOf, type View } from "./real.ts";
import { SAMPLE_CLUSTER, SAMPLE_HOST } from "./samples/host.ts";
import { sceneProblems } from "./scene.ts";
import { storyProblems } from "./story.ts";

const sample = readHost(SAMPLE_HOST);
const cards = cardsOf(sample);
const problemsOf = ({ scene, story }: View): string[] => [...sceneProblems(scene, CATALOG), ...storyProblems(story, scene)];
const labels = ({ scene }: View): string[] => scene.nodes.flatMap((node) => (node.label === undefined ? [] : [node.label]));
const link = (more: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> => ({ ifname: "eth0", flags: ["UP", "LOWER_UP"], operstate: "UP", link_type: "ether", num_tx_queues: 1, num_rx_queues: 1, ...more });

describe("the readers of a host", () => {
  it("divide the output of many commands into values", () => {
    expect(jsonValues('[{"a":"]"}]\n{"b":"\\"}"}\n[]')).toEqual([[{ a: "]" }], { b: '"}' }, []]);
    expect(jsonValues("  \n")).toEqual([]);
    expect(() => jsonValues('[{"a":1}')).toThrow(/has no end/);
    expect(() => jsonValues("bash: ip: not found")).toThrow(/is not JSON/);
    expect(() => jsonValues("[]]")).toThrow(/no start/);
  });

  it("read the state, the kind and the places of a device", () => {
    const [veth, down, bare] = readLinks(JSON.stringify([link({ ifname: "veth1", link_index: 4, link_netnsid: 0, link: "x", linkinfo: { info_kind: "veth" } }), {}, link({ ifname: "eno1", flags: ["NO-CARRIER", "UP"], operstate: "DOWN" }), { ifname: "eth9", flags: [], link_type: "ether" }]));
    // the name of a device in another namespace has no meaning on this host
    expect(veth).toMatchObject({ kind: "veth", elsewhere: true, up: true, carrier: true });
    expect(veth).not.toHaveProperty("parent");
    expect(down).toMatchObject({ name: "eno1", up: true, carrier: false, vague: false });
    expect(bare).toMatchObject({ up: false, vague: true });
    expect(JSON.stringify(readLinks(JSON.stringify([link({ address: "02:00:5e:00:53:01" })])))).not.toContain("02:00:5e");
  });

  it("read the routes of the two families, and tell each route that the walk cannot use", () => {
    const { routes, left } = readRoutes(
      JSON.stringify([
        { dst: "default", gateway: "192.0.2.1", dev: "eth0", metric: 100 },
        { dst: "default", gateway: "2001:db8::1", dev: "eth0" },
        { dst: "192.0.2.7", dev: "eth0" },
        { dst: "10.0.0.0/8", type: "blackhole" },
        { dst: "10.1.0.0/16", nexthops: [{ gateway: "192.0.2.2", dev: "eth0" }, { gateway: "192.0.2.3", dev: "eth1" }] },
      ]),
    );
    expect(routes).toEqual([
      { prefix: "0.0.0.0", length: 0, device: "eth0", via: "192.0.2.1", metric: 100 },
      { prefix: "::", length: 0, device: "eth0", via: "2001:db8::1" },
      { prefix: "192.0.2.7", length: 32, device: "eth0" },
      { prefix: "10.1.0.0", length: 16, device: "eth0", via: "192.0.2.2" },
    ]);
    expect(left).toHaveLength(2);
    expect(() => readRoutes('[{"dst":"home","dev":"eth0"}]')).toThrow(RangeError);
  });

  it("join a card with its slot, in each form of the slot", () => {
    expect([pciSlot("1f:00.0"), pciSlot("0000:1F:00.0"), pciSlot("virtio0")]).toEqual(["0000:1f:00.0", "0000:1f:00.0", "virtio0"]);
    expect(readPci("Slot:\t1f:00.0\nClass:\tEthernet controller\nModule:\ta\nModule:\tb\n\nSlot:\t20:00.0\nDriver:\tigb\n")).toEqual([{ slot: "0000:1f:00.0", kind: "Ethernet controller" }, { slot: "0000:20:00.0", kind: "", driver: "igb" }]);
    expect(() => readPci("1f:00.0 Ethernet controller: a card")).toThrow(/lspci -vmm/);
  });

  it("read the places, the queues and the speeds of the kernel files", () => {
    const sys = readSysNet(
      [
        "total 0",
        "lrwxrwxrwx 1 root root 0 Jan 1 00:00 eth0 -> ../../devices/pci0000:00/0000:00:1c.0/0000:02:00.0/net/eth0",
        "lrwxrwxrwx 1 root root 0 Jan 1 00:00 usb0 -> ../../devices/pci0000:00/0000:00:14.0/usb2/2-1/2-1:1.0/net/usb0",
        "lrwxrwxrwx 1 root root 0 Jan 1 00:00 ens3 -> ../../devices/pci0000:00/0000:00:03.0/virtio0/net/ens3",
        "lrwxrwxrwx 1 root root 0 Jan 1 00:00 br0 -> ../../devices/virtual/net/br0",
        "/sys/class/net/eth0/queues/rx-0",
        "/sys/class/net/eth0/queues/rx-11",
        "/sys/class/net/eth0/queues/tx-0",
        "/sys/class/net/eth0/device/physfn",
        "/sys/class/net/eth0/speed:10000",
        "/sys/class/net/usb0/speed:-1",
      ].join("\n"),
    );
    // the last slot of the path is the card, and a slot before it is a bridge of the bus
    expect(sys.get("eth0")).toEqual({ virtual: false, bus: "pci", slot: "0000:02:00.0", rx: 12, tx: 1, isFunction: true, speed: 10_000 });
    expect(sys.get("usb0")).toEqual({ virtual: false, bus: "usb" });
    expect(sys.get("ens3")).toEqual({ virtual: false, bus: "virtio" });
    expect(sys.get("br0")).toEqual({ virtual: true });
  });

  it("read the queues, the rings and the features of a card from separate outputs", () => {
    const text = ['[{"ifname":"eth0","rx-max":4096,"tx-max":4096,"rx":512,"tx":1024}]', '[{"ifname":"eth0","combined-max":16,"combined":4,"other":1}]', '[{"ifname":"eth0","tx-checksumming":{"active":true,"fixed":false},"tcp-segmentation-offload":{"active":false,"fixed":false},"receive-hashing":{"active":false,"fixed":true}}]'].join("\n");
    expect(readCardSettings(text).get("eth0")).toEqual({ rx: 4, tx: 4, most: 16, rxRing: 512, txRing: 1024, features: { "tx-checksumming": "on", "tcp-segmentation-offload": "off", "receive-hashing": "none" } });
  });
});

describe("the sample host", () => {
  it("shows each NIC, each queue and each chain of the sample", () => {
    expect(sample.problems).toEqual([]);
    const devices = devicesView(sample);
    expect(labels(devices)).toEqual(expect.arrayContaining(sample.links.map(({ name }) => name)));
    expect(cards.map((card) => card.link.name)).toEqual(["eno1", "enp65s0f0", "enp65s0f1", "enp65s0f1v0"]);
    for (const card of cards) {
      const { nodes } = cardView(card).scene;
      for (const side of ["rx", "tx"] as const) {
        const shown = nodes.filter((node) => node.part === `${side}-ring`).flatMap((node) => {
          const [first, last] = [...node.label!.matchAll(/\d+/g)].map(([digits]) => Number(digits));
          return Array.from({ length: (last ?? first!) - first! + 1 }, (_, index) => first! + index);
        });
        expect(shown, `${card.link.name} ${side}`).toEqual(Array.from({ length: card.queues![side] }, (_, index) => index));
      }
    }
    expect(labels(chainsView(sample)!).sort()).toEqual(sample.rules.chains.map((chain) => chain.name).sort());
  });

  it("gives scenes and stories with no problem", () => {
    for (const view of [devicesView(sample), chainsView(sample)!, ...cards.map(cardView)]) expect(problemsOf(view), view.scene.id).toEqual([]);
  });

  it("follows the default route down to a card", () => {
    expect(devicesView(sample).story.headline).toBe("A packet to the outside goes through br0, bond0, enp65s0f0.");
  });

  it("joins the facts of a card from each output", () => {
    const [onboard, first, , vf] = cards;
    expect(onboard!.link.carrier).toBe(false);
    expect(first).toMatchObject({ driver: "ice", speed: 25_000, queues: { rx: 16, tx: 16 }, isFunction: false });
    expect(first!.features).toEqual({ queues: "16 to receive and 16 to send, of 64", rss: "yes", checksum: "yes", segments: "yes", timestamps: "unknown" });
    expect(vf).toMatchObject({ isFunction: true, features: { segments: "off" } });
  });

  it("joins a card by the files of the kernel when ip does not name the slot", () => {
    const links = SAMPLE_HOST.links.replaceAll('"parentbus":"pci",', "").replace(/"parentdev":"[^"]+",/g, "");
    expect(links).not.toContain("0000:41");
    expect(cardsOf(readHost({ ...SAMPLE_HOST, links })).map((card) => card.driver)).toEqual(["igb", "ice", "ice", "iavf"]);
    expect(cardsOf(readHost({ links }))).toEqual([]);
  });

  it("puts each device on a line below its holder, and the cards on the last line", () => {
    const row = (name: string): number | undefined => devicesView(sample).scene.nodes.find((node) => node.id === `device ${name}`)!.row;
    expect(["br0", "bond0.20", "bond0", "tap0", "enp65s0f0", "eno1"].map(row)).toEqual([0, 0, 1, 1, 2, 2]);
    // two devices that hold each other do not stop the drawing
    const loop = readHost({ links: JSON.stringify([link({ ifname: "a", master: "b", linkinfo: { info_kind: "bridge" } }), link({ ifname: "b", master: "a", linkinfo: { info_kind: "bridge" } })]) });
    expect(problemsOf(devicesView(loop))).toEqual([]);
  });

  it("walks a packet through the rules of the host", () => {
    const host = kernelHostOf(sample);
    const walk = (more: Partial<KernelSettings>): string => kernelPath({ ...KERNEL_DEFAULTS, host: "own", source: "203.0.113.7", destination: "192.0.2.10", ...more }, host).end;
    expect(walk({ port: 443 })).toBe("program");
    // only a peer of the tunnel can use the port 22
    expect(walk({ port: 22 })).toBe("drop");
    expect(walk({ port: 22, source: "10.99.0.7" })).toBe("program");
    // the port forward to the container
    expect(walk({ port: 8080 })).toBe("wire");
  });
});

describe("a host with fewer records", () => {
  it("draws the devices from the first output only", () => {
    const host = readHost({ links: SAMPLE_HOST.links });
    expect(problemsOf(devicesView(host))).toEqual([]);
    expect(chainsView(host)).toBeNull();
    // `ip` names the bus, thus the cards stay
    expect(cardsOf(host).map((card) => card.link.name)).toEqual(cards.map((card) => card.link.name));
    for (const card of cardsOf(host)) expect(problemsOf(cardView(card))).toEqual([]);
  });

  it("tells a wrong output, and keeps the others", () => {
    const host = readHost({ ...SAMPLE_HOST, routes: "Error: argument is wrong", rules: "{}" });
    expect(host.problems).toHaveLength(2);
    expect(host.problems[0]).toMatch(/^The routes: the text is not JSON/);
    expect(problemsOf(devicesView(host))).toEqual([]);
    expect(devicesView(host).story.headline).toContain("no default route");
  });

  it("does not guess the kind of a device without the details", () => {
    const host = readHost({ links: '[{"ifname":"veth1","flags":["UP"],"link_type":"ether"}]' });
    expect(host.problems[0]).toContain("Add -d");
    expect(cardsOf(host)).toEqual([]);
    expect(devicesView(host).scene.nodes[1]!.part).toBe("kernel-device");
  });

  it("draws a guest with a virtio card, and a host with no device", () => {
    const guest = readHost({ links: JSON.stringify([link({ parentbus: "virtio", parentdev: "virtio0" })]) });
    const [card] = cardsOf(guest);
    expect([problemsOf(devicesView(guest)), problemsOf(cardView(card!))]).toEqual([[], []]);
    expect(cardView(card!).scene.nodes.map((node) => node.part)).toContain("virtio-net");
    expect(problemsOf(devicesView(readHost({})))).toEqual([]);
    expect(kernelHostOf(readHost({})).peers).toHaveLength(2);
  });

  it("keeps the cards of a host with many pods, and tells what it leaves out", () => {
    const many = Array.from({ length: 300 }, (_, index) => link({ ifname: `veth${index}`, linkinfo: { info_kind: "veth" } }));
    const view = devicesView(readHost({ links: JSON.stringify([...many, link({ parentbus: "pci", parentdev: "0000:02:00.0", num_rx_queues: 128, num_tx_queues: 1 })]) }));
    expect(labels(view)).toContain("eth0");
    expect(view.scene.nodes.length).toBeLessThan(30);
    expect(view.story.headline).toContain("leaves out 277 devices");
  });
});

describe("the sample cluster", () => {
  const { cluster, problems } = readClusterText(SAMPLE_CLUSTER);

  it("puts the namespaces of the system at the end", () => {
    expect(problems).toEqual([]);
    expect(spacesOf(cluster)).toEqual(["default", "kube-system"]);
  });

  it("cuts the line from a Service to a pod that is not ready", () => {
    for (const space of spacesOf(cluster)) expect(problemsOf(clusterView(cluster, space)!), space).toEqual([]);
    const { scene, story } = clusterView(cluster, "default")!;
    expect(scene.links.filter(({ cut }) => cut)).toEqual([{ from: "service web", to: "pod web-2", kind: "lookup", cut: true }]);
    expect(scene.nodes.find(({ id }) => id === "service web")!.state).toBe("changed");
    expect(story.headline).toBe("The namespace default has 1 Service and 4 pods, and 1 is not ready.");
  });

  it("reads an absent condition as ready, and keeps no environment variable", () => {
    const text = JSON.stringify({ items: [{ kind: "Pod", metadata: { name: "a" }, spec: { containers: [{ env: [{ name: "TOKEN", value: "hidden-value" }] }] } }, { kind: "EndpointSlice", metadata: { name: "s", labels: { "kubernetes.io/service-name": "s" } }, endpoints: [{ addresses: ["10.0.0.1"] }] }] });
    const read = readClusterText(text);
    expect(read.cluster.endpoints[0]!.ready).toBe(true);
    expect(JSON.stringify(read)).not.toContain("hidden-value");
    expect(readClusterText("NAME READY").problems).toHaveLength(1);
  });
});
