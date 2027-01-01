import type { Exec } from "./acts.ts";
import type { RadioFault, RadioPart } from "./host-faults.ts";
import { stopService, until, write } from "./host-services.ts";

/**
 * This module gives a client a radio, from the kernel module `mac80211_hwsim`. The module makes two virtual radios. One goes
 * into the namespace of the client, and one into the namespace of an access point. The access point is hostapd, and the client joins with wpa_supplicant. The
 * two sides use the Wi-Fi code of the kernel. Only the air is false: each frame arrives, and the module gives its signal.
 */

/** This name is the interface of the radio at the client and at the access point. */
export const RADIO_DEVICE = "wlan0";
/** These addresses are the two ends of the radio, in the prefix for tests of networks (RFC 2544). Docker gives none of them. */
export const RADIO_ADDRESS = { client: "198.18.0.2", ap: "198.18.0.1" } as const;
/** This time is how long a join, or its refusal, can go on, in milliseconds. */
const JOIN_MS = 45_000;
const MODULE = "mac80211_hwsim";
/** This prefix starts a program of the machine itself: its own modprobe knows the modules of its kernel. */
const MACHINE = ["nsenter", "--target", "1", "--mount", "--"];
/** This share is the use of the channel that the access point tells with no fault. */
const QUIET = 0.1;

/** This part is the access point of a lab, with the control of the signal. */
export interface RadioPlace {
  /** This exec starts a command in the access point. */
  readonly ap: Exec;
  readonly part: RadioPart;
  /** This function sets the signal of each frame of the two radios, in dBm. */
  readonly signal: (dbm: number) => Promise<void>;
}

/** This function gives the use of a channel in the form of the standard: 255 parts. */
export const channelUse = (use: number): number => Math.round(use * 255);

/** This function gives the settings of the access point. Its beacons tell the use of the channel in the element BSS Load (11): the count of stations, the use, and the free capacity. */
export const accessPointConfig = (part: RadioPart, passphrase: string, use: number): string =>
  [
    `interface=${RADIO_DEVICE}`,
    "driver=nl80211",
    `ssid=${part.ssid}`,
    "hw_mode=g",
    "channel=1",
    "wpa=2",
    "wpa_key_mgmt=WPA-PSK",
    "rsn_pairwise=CCMP",
    `wpa_passphrase=${passphrase}`,
    `vendor_elements=0b050100${channelUse(use).toString(16).padStart(2, "0")}0000`,
    "",
  ].join("\n");

/** This function gives the settings of the client. It looks at one channel only, thus a join takes less time. */
export const stationConfig = (part: RadioPart): string =>
  `ctrl_interface=/run/wpa_supplicant\nnetwork={\n  ssid="${part.ssid}"\n  psk="${part.passphrase}"\n  key_mgmt=WPA-PSK\n  scan_freq=2412\n}\n`;

/** This function gives a passphrase that is not the passphrase of the client, with the same length. */
export const otherPassphrase = (passphrase: string): string => `${passphrase.slice(0, -1)}${passphrase.endsWith("0") ? "1" : "0"}`;

/** A radio state is what the client knows of its radio. */
export interface RadioState {
  /** This value is true when the client is with an access point. */
  readonly joined: boolean;
  /** This number is the signal of the access point in dBm, or null for a client that is with none. */
  readonly signal: number | null;
  /** This value is true when the client hears the network. */
  readonly heard: boolean;
  /** This number is the use of the channel in 255 parts, as the access point tells it, or null. */
  readonly use: number | null;
}

/** This function reads the state of a radio from the texts of `iw dev wlan0 link` and `iw dev wlan0 scan dump`. */
export const radioState = (link: string, scan: string, ssid: string): RadioState => {
  const signal = /^\s*signal: (-?\d+)/m.exec(link)?.[1];
  const found = scan.split(/^BSS /m).find((each) => each.split("\n").some((line) => line.trim() === `SSID: ${ssid}`));
  const use = found === undefined ? undefined : /channel utili[sz]ation: (\d+)\/255/.exec(found)?.[1];
  return { joined: /^Connected to /m.test(link), signal: signal === undefined ? null : Number(signal), heard: found !== undefined, use: use === undefined ? null : Number(use) };
};

/** This function reads the state of the radio of a client. */
const stateOf = async (client: Exec, ssid: string): Promise<RadioState> =>
  radioState(await client(["iw", "dev", RADIO_DEVICE, "link"]), await client(["iw", "dev", RADIO_DEVICE, "scan", "dump"]), ssid);

/** This function starts a command of wpa_supplicant. */
const station = (client: Exec, ...words: readonly string[]): Promise<string> => client(["wpa_cli", "-i", RADIO_DEVICE, ...words]);

/** This function starts the access point again with other settings. The client leaves first, forgets its last scan and asks to join after, thus no state of the access point before it stays. */
const restart = async (client: Exec, { ap, part }: RadioPlace, passphrase: string, use: number): Promise<void> => {
  await station(client, "disconnect");
  await stopService(ap, "ap");
  await write(ap, "/run/harness/hostapd.conf", accessPointConfig(part, passphrase, use));
  await ap(["hostapd", "-B", "-P", "/run/harness/ap.pid", "/run/harness/hostapd.conf"]);
  // a client that did a scan in the last seconds joins from that scan, and does not hear the new beacon: thus it forgets the scan
  await station(client, "bss_flush", "0");
  // this command also ends the time that a client waits after a refusal
  await station(client, "select_network", "0");
};

/** This function sets the state of the radio, and waits until the client has it. `good` is the state of the topology. */
export const setRadio = async (client: Exec, place: RadioPlace, form: RadioFault | "good", waitMs: number = JOIN_MS): Promise<void> => {
  const { part } = place;
  const kind = form === "good" ? "good" : form.form;
  const signal = form !== "good" && form.form === "weak" ? form.signal : part.signal;
  const use = form !== "good" && form.form === "busy" ? form.use : QUIET;
  await place.signal(signal);
  if (kind !== "weak") await restart(client, place, kind === "refused" ? otherPassphrase(part.passphrase) : part.passphrase, use);
  let last = "";
  const wanted = async (): Promise<boolean> => {
    const state = await stateOf(client, part.ssid);
    // the supplicant sets the network off for a time only after a refusal of the key
    const text = kind === "refused" ? await station(client, "list_networks") : await station(client, "status");
    last = `${JSON.stringify(state)} ${text}`;
    if (kind === "refused") return !state.joined && text.includes("[TEMP-DISABLED]");
    return /^wpa_state=COMPLETED$/m.test(text) && state.signal === signal && state.use === channelUse(use);
  };
  await until(wanted, () => `the radio of the client is not ${kind} (${last})`, waitMs);
};

/** These are the two radios of a lab, with their end. */
export interface Radios {
  readonly signal: (dbm: number) => Promise<void>;
  readonly close: () => Promise<void>;
}

/**
 * This function loads the module with two radios, and moves one radio into each namespace. The exec is in the namespaces of the
 * machine for its network and its processes. A machine has one pair of radios at a time, thus the function throws when the module is there.
 */
export const openRadios = async (machine: Exec, ends: Readonly<Record<"client" | "ap", { readonly exec: Exec; readonly pid: number }>>): Promise<Radios> => {
  if ((await machine([...MACHINE, "sh", "-c", `ls /sys/module | grep -x ${MODULE} || true`])).trim() !== "") throw new Error(`the machine has the module ${MODULE} already: one lab with a radio can be open at a time`);
  await machine([...MACHINE, "modprobe", MODULE, "radios=2"]);
  const close = async (): Promise<void> => {
    await machine([...MACHINE, "modprobe", "-r", MODULE]);
  };
  try {
    const listed = await machine([...MACHINE, "find", `/sys/devices/virtual/${MODULE}`, "-maxdepth", "3", "-name", "phy*"]);
    const phys = listed.split("\n").flatMap((line) => /\/ieee80211\/(phy\d+)$/.exec(line.trim())?.[1] ?? []).sort();
    if (phys.length !== 2) throw new Error(`the module ${MODULE} gave ${phys.length} radios, and not 2: ${listed}`);
    for (const [at, end] of (["ap", "client"] as const).entries()) {
      const { exec, pid } = ends[end];
      const phy = phys[at]!;
      await machine(["iw", "phy", phy, "set", "netns", String(pid)]);
      const device = /\bInterface (\S+)/.exec(await exec(["iw", "dev"]))?.[1];
      if (device === undefined) throw new Error(`the radio ${phy} has no interface at the ${end}`);
      if (device !== RADIO_DEVICE) await exec(["ip", "link", "set", "dev", device, "name", RADIO_DEVICE]);
      // the signal of a frame is the power of its sender plus the value of the module: at a power of 0 dBm, it is the value
      await exec(["iw", "phy", phy, "set", "txpower", "fixed", "0"]);
      await exec(["ip", "addr", "add", `${RADIO_ADDRESS[end]}/30`, "dev", RADIO_DEVICE]);
    }
    return {
      async signal(dbm) {
        for (const phy of phys) {
          const path = `/sys/kernel/debug/ieee80211/${phy}/hwsim/rx_rssi`;
          // some kernels take no sign in such a file: the second form is the same 64 bits with no sign
          await machine([...MACHINE, "sh", "-c", 'echo "$1" 2>/dev/null >"$3" || echo "$2" >"$3"', "sh", String(dbm), BigInt.asUintN(64, BigInt(dbm)).toString(), path]);
        }
      },
      close,
    };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
};

/** This function starts the client side of the radio, and joins the access point. */
export const startRadio = async (client: Exec, place: RadioPlace): Promise<void> => {
  await write(client, "/run/harness/station.conf", stationConfig(place.part));
  await client(["wpa_supplicant", "-B", "-D", "nl80211", "-i", RADIO_DEVICE, "-c", "/run/harness/station.conf", "-P", "/run/harness/station.pid"]);
  await setRadio(client, place, "good");
};
