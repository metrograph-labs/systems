import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { RadioFault } from "./host-faults.ts";
import { hostFaultProblems, hostProblems } from "./host-faults.ts";
import type { RadioPlace } from "./host-radio.ts";
import { accessPointConfig, channelUse, openRadios, otherPassphrase, radioState, setRadio, startRadio, stationConfig } from "./host-radio.ts";
import { HOST_TOPOLOGIES } from "./host-topologies.ts";

const PART = { ssid: "lab", passphrase: "lab-passphrase", signal: -50 };

/** This function gives an access point and a client that act as hostapd and wpa_supplicant do, and the log of their commands. */
const air = () => {
  const log: string[] = [];
  const files = new Map<string, string>();
  let signal = 0;
  let running = false;
  let joined = false;
  /** This text is the use of the channel in the last scan of the client, or undefined for a client that forgot its scan. */
  let scanned: string | undefined;
  const key = (text: string | undefined, name: string): string | undefined => new RegExp(`${name}="?([^"\n]+)`).exec(text ?? "")?.[1];
  const settings = () => files.get("/run/harness/hostapd.conf");
  const shared = (argv: readonly string[]): string | undefined => {
    if (argv[2]?.startsWith("printf")) return files.set(argv[5]!, argv[4]!) && "";
    if (argv[0] !== "sh") return undefined;
    if (argv.at(-1) === "/proc/41/stat") return running ? "41 (hostapd) S 1" : "";
    return running ? "41\n" : "";
  };
  const ap = async (argv: readonly string[]) => {
    const text = shared(argv);
    if (text !== undefined) return text;
    log.push(`ap: ${argv.join(" ")}`);
    if (argv[0] === "hostapd") running = true;
    if (argv[0] === "kill") running = false;
    return "";
  };
  const client = async (argv: readonly string[]) => {
    const text = shared(argv);
    if (text !== undefined) return text;
    if (argv[0] === "iw") {
      return argv.at(-1) === "link"
        ? joined
          ? `Connected to 02:00:00:00:00:00 (on wlan0)\n\tSSID: lab\n\tsignal: ${signal} dBm\n`
          : "Not connected.\n"
        : `BSS 02:00:00:00:00:00(on wlan0)\n\tsignal: ${signal}.00 dBm\n\tSSID: lab\n\tBSS Load:\n\t\t * station count: 1\n\t\t * channel utilisation: ${Number.parseInt(scanned ?? "0", 16)}/255\n`;
    }
    const word = argv[3];
    if (word === "status") return `wpa_state=${joined ? "COMPLETED" : "SCANNING"}\n`;
    if (word === "list_networks") return `0\tlab\tany\t${joined ? "[CURRENT]" : "[TEMP-DISABLED]"}\n`;
    log.push(`client: ${argv.join(" ")}`);
    if (word === "disconnect") joined = false;
    if (word === "bss_flush") scanned = undefined;
    // a client that has a new scan joins from it, and does not scan again
    if (word === "select_network") scanned ??= /vendor_elements=0b050100(..)0000/.exec(settings() ?? "")?.[1];
    if (word === "select_network") joined = running && key(settings(), "wpa_passphrase") === key(files.get("/run/harness/station.conf"), "psk");
    return "";
  };
  const place: RadioPlace = {
    ap,
    part: PART,
    async signal(dbm) {
      signal = dbm;
      log.push(`signal ${dbm}`);
    },
  };
  return { client, place, log };
};

describe("the radio of a client", () => {
  it("joins with the good settings, and has each state of a fault and the good state after it", async () => {
    const { client, place, log } = air();
    await startRadio(client, place);
    expect(log[0]).toMatch(/^client: wpa_supplicant -B -D nl80211 -i wlan0 /);
    const read = async () => radioState(await client(["iw", "dev", "wlan0", "link"]), await client(["iw", "dev", "wlan0", "scan", "dump"]), "lab");
    const good = { joined: true, signal: -50, heard: true, use: 26 };
    const cases: Array<[RadioFault, object]> = [
      [{ form: "weak", signal: -85 }, { ...good, signal: -85 }],
      [{ form: "busy", use: 0.9 }, { ...good, use: 230 }],
      [{ form: "refused" }, { ...good, joined: false, signal: null }],
    ];
    expect(await read()).toEqual(good);
    for (const [fault, state] of cases) {
      await setRadio(client, place, fault);
      expect(await read()).toEqual(state);
      await setRadio(client, place, "good");
      expect(await read()).toEqual(good);
    }
  });

  it("keeps the join of a client whose signal goes down, and leaves before the access point starts again", async () => {
    const { client, place, log } = air();
    await startRadio(client, place);
    log.length = 0;
    await setRadio(client, place, { form: "weak", signal: -85 });
    expect(log).toEqual(["signal -85"]);
    log.length = 0;
    await setRadio(client, place, { form: "refused" });
    expect(log.map((line) => line.split(" ").slice(0, 6).join(" ").replace(" /run/harness/hostapd.conf", ""))).toEqual(["signal -50", "client: wpa_cli -i wlan0 disconnect", "ap: kill -TERM 41", "ap: rm -f /run/harness/ap.pid", "ap: hostapd -B -P /run/harness/ap.pid", "client: wpa_cli -i wlan0 bss_flush 0", "client: wpa_cli -i wlan0 select_network 0"]);
  });

  it("throws with the state that the client has, when it does not get the wanted one", async () => {
    const { client, place } = air();
    await expect(setRadio(client, { ...place, signal: async () => undefined }, { form: "weak", signal: -85 }, 10)).rejects.toThrow(/the radio of the client is not weak \(\{"joined":false.*SCANNING[^]*after 0.01 s/);
  });

  it("states the use of the channel in 255 parts, in an element of seven bytes", () => {
    expect([0, 0.1, 0.9, 1].map(channelUse)).toEqual([0, 26, 230, 255]);
    fc.assert(
      fc.property(fc.double({ min: 0, max: 1, noNaN: true }), (use) => {
        const element = /^vendor_elements=(.*)$/m.exec(accessPointConfig(PART, PART.passphrase, use))![1]!;
        expect(Buffer.from(element, "hex")).toEqual(Buffer.from([11, 5, 1, 0, channelUse(use), 0, 0]));
      }),
      { seed: 185, numRuns: 100 },
    );
    expect(stationConfig(PART)).toContain('psk="lab-passphrase"');
    for (const each of ["lab-passphrase", "00000000"]) expect([otherPassphrase(each) === each, otherPassphrase(each).length]).toEqual([false, each.length]);
  });

  it("reads the network of its name only, and a client that hears nothing", () => {
    const scan = "BSS 02:00:00:00:00:01(on wlan0)\n\tSSID: lab2\n\t\t * channel utilisation: 9/255\nBSS 02:00:00:00:00:02(on wlan0)\n\tSSID: lab\n";
    expect(radioState("Not connected.\n", scan, "lab")).toEqual({ joined: false, signal: null, heard: true, use: null });
    expect(radioState("Not connected.\n", scan, "lab2").use).toBe(9);
    expect(radioState("Not connected.\n", "", "lab").heard).toBe(false);
  });
});

describe("the two radios of a machine", () => {
  /** This function gives a machine whose module gives some radios, and the log of its commands. */
  const machineOf = ({ loaded = "", phys = ["phy3", "phy4"], device = "wlan7" } = {}) => {
    const log: string[] = [];
    const exec = (name: string) => async (argv: readonly string[]) => {
      const text = argv.filter((word) => !["nsenter", "--target", "1", "--mount", "--"].includes(word)).join(" ");
      log.push(`${name}: ${text}`);
      if (text.includes("/sys/module")) return loaded;
      if (text.startsWith("find")) return phys.map((phy, at) => `/sys/devices/virtual/mac80211_hwsim/hwsim${at}/ieee80211/${phy}\n`).join("");
      return text === "iw dev" ? `phy#3\n\tInterface ${device}\n` : "";
    };
    return { log, open: () => openRadios(exec("machine"), { ap: { exec: exec("ap"), pid: 10 }, client: { exec: exec("client"), pid: 20 } }) };
  };

  it("moves one radio to each side, sets the signal of the two, and unloads the module", async () => {
    const { log, open } = machineOf();
    const radios = await open();
    expect(log).toEqual(expect.arrayContaining(["machine: modprobe mac80211_hwsim radios=2", "machine: iw phy phy3 set netns 10", "machine: iw phy phy4 set netns 20", "client: ip link set dev wlan7 name wlan0", "client: ip addr add 198.18.0.2/30 dev wlan0"]));
    log.length = 0;
    await radios.signal(-85);
    expect(log.map((line) => line.split('"$3" sh ')[1])).toEqual(["-85 18446744073709551531 /sys/kernel/debug/ieee80211/phy3/hwsim/rx_rssi", "-85 18446744073709551531 /sys/kernel/debug/ieee80211/phy4/hwsim/rx_rssi"]);
    await radios.close();
    expect(log.at(-1)).toBe("machine: modprobe -r mac80211_hwsim");
  });

  it("does not touch the module of another lab, and unloads its own module after an error", async () => {
    const busy = machineOf({ loaded: "mac80211_hwsim\n" });
    await expect(busy.open()).rejects.toThrow("one lab with a radio can be open at a time");
    expect(busy.log).toHaveLength(1);
    const one = machineOf({ phys: ["phy3"] });
    await expect(one.open()).rejects.toThrow("gave 1 radios, and not 2");
    expect(one.log.at(-1)).toBe("machine: modprobe -r mac80211_hwsim");
  });
});

describe("the data of a radio fault", () => {
  const { radio } = HOST_TOPOLOGIES;
  const problems = (fault: RadioFault) => hostFaultProblems({ kind: "radio", fault }, radio);

  it("names a topology with no access point, and a value that a radio cannot have", () => {
    expect(hostProblems(radio)).toEqual([]);
    expect(hostFaultProblems({ kind: "radio", fault: { form: "refused" } }, HOST_TOPOLOGIES.link)).toEqual(["radio: the topology has no access point (host.radio)"]);
    for (const signal of [-50, -101, -60.5]) expect(problems({ form: "weak", signal })).toEqual([expect.stringContaining("the weak signal is not")]);
    for (const use of [0, 1.1, Number.NaN]) expect(problems({ form: "busy", use })).toEqual([expect.stringContaining("the use of the channel is not")]);
    expect([problems({ form: "weak", signal: -51 }), problems({ form: "busy", use: 1 })]).toEqual([[], []]);
  });

  it("names a part that cannot go into a file of settings", () => {
    const part = (more: Partial<typeof PART>) => hostProblems({ name: "t", hops: [], host: { radio: { ...PART, ...more } } });
    expect(part({ ssid: 'a"\nb' })).toEqual([expect.stringContaining("the name of the access point")]);
    for (const passphrase of ["short", "a\nssid=other", 'quote"quote']) expect(part({ passphrase })).toEqual([expect.stringContaining("the passphrase of the access point")]);
    expect(part({ signal: 0 })).toEqual([expect.stringContaining("the signal of the access point")]);
  });
});
