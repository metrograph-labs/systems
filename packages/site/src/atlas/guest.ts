/**
 * One frame between a guest and the wire, on each path that a hypervisor has. A step tells which part does the work, if
 * it copies the frame, and if the guest stops for it. No law of this site gives the time of a step.
 */
import type { Scene, SceneLink } from "./scene.ts";
import { inSequence, type Step, type Story } from "./story.ts";

export type GuestPathId = "qemu" | "vhost" | "vhost-user" | "vf";

export interface GuestSettings {
  readonly path: GuestPathId;
  readonly direction: "send" | "receive";
}

export const GUEST_DEFAULTS: GuestSettings = { path: "vhost", direction: "send" };

export const GUEST_PATHS: ReadonlyArray<{ readonly id: GuestPathId; readonly label: string; readonly note: string }> = [
  { id: "qemu", label: "virtio-net with QEMU", note: "a process of user space moves each frame" },
  { id: "vhost", label: "virtio-net with vhost-net", note: "a worker of the kernel moves each frame" },
  { id: "vhost-user", label: "virtio-net with vhost-user", note: "a program polls the ring and has the card in user space" },
  { id: "vf", label: "A virtual function", note: "the card reads the memory of the guest" },
];

const NODES: Readonly<Record<GuestPathId, readonly string[]>> = {
  qemu: ["guest-stack", "virtio-driver", "qemu", "kvm", "tun", "bridge", "virtqueue", "nic", "cable"],
  vhost: ["guest-stack", "virtio-driver", "kvm", "vhost", "tun", "bridge", "virtqueue", "nic", "cable"],
  "vhost-user": ["guest-stack", "virtio-driver", "vhost-user", "kvm", "virtqueue", "nic", "cable"],
  vf: ["guest-stack", "vf-driver", "tx-ring", "rx-ring", "iommu", "vf", "embedded-switch", "cable"],
};

const link = (from: string, to: string, kind: SceneLink["kind"]): SceneLink => ({ from, to, kind });
const VIRTIO_LINKS = [link("guest-stack", "virtio-driver", "call"), link("virtio-driver", "virtqueue", "memory"), link("virtio-driver", "kvm", "call"), link("nic", "cable", "wire")];
const TAP_LINKS = [link("tun", "bridge", "call"), link("bridge", "nic", "bus")];
const LINKS: Readonly<Record<GuestPathId, readonly SceneLink[]>> = {
  qemu: [...VIRTIO_LINKS, ...TAP_LINKS, link("kvm", "qemu", "call"), link("virtqueue", "qemu", "memory"), link("qemu", "tun", "call")],
  vhost: [...VIRTIO_LINKS, ...TAP_LINKS, link("kvm", "vhost", "call"), link("virtqueue", "vhost", "memory"), link("vhost", "tun", "call")],
  "vhost-user": [...VIRTIO_LINKS, link("virtqueue", "vhost-user", "memory"), link("vhost-user", "kvm", "call"), link("vhost-user", "nic", "bus")],
  vf: [
    link("guest-stack", "vf-driver", "call"),
    link("vf-driver", "tx-ring", "memory"),
    link("vf-driver", "rx-ring", "memory"),
    link("vf-driver", "vf", "bus"),
    link("tx-ring", "iommu", "memory"),
    link("rx-ring", "iommu", "memory"),
    link("iommu", "vf", "bus"),
    link("vf", "embedded-switch", "bus"),
    link("embedded-switch", "cable", "wire"),
  ],
};

/** This function gives the scene of one path of a guest. */
export const guestScene = (path: GuestPathId): Scene => ({
  id: `guest-${path}`,
  title: `A guest with ${GUEST_PATHS.find((each) => each.id === path)!.label.replace(/^A/, "a")}`,
  kind: "sample",
  nodes: NODES[path].map((id) => (id === "tun" ? { id, part: id, label: "tap" } : { id, part: id })),
  links: LINKS[path],
});

/** The bytes of the frame of the story. */
const FRAME = 1514;
/** The word of a step that stops the guest. */
const EXIT = "VM exit";

const move = (token: Step["token"], from: string, to: string, label: string, more: Partial<Step> = {}): Step => ({ token, from, to, label, takes: 0, ...more });
const copy = (from: string, to: string, label: string): Step => move("packet", from, to, label, { copies: FRAME });

const toRing = [move("packet", "guest-stack", "virtio-driver", "The stack of the guest gives the frame to the driver."), move("descriptor", "virtio-driver", "virtqueue", "The driver writes a descriptor into the shared ring.")];
const kick = move("call", "virtio-driver", "kvm", "The driver writes the doorbell. The guest stops, and KVM sees the write.", { verdict: EXIT });
const toWire = [move("packet", "tun", "bridge", "The frame goes into the network stack of the host."), move("packet", "bridge", "nic", "The bridge gives the frame to the card."), move("symbols", "nic", "cable", "The card sends the frame.")];
const fromWire = [move("symbols", "cable", "nic", "The frame comes from the wire."), move("packet", "nic", "bridge", "The host takes the frame, and the bridge reads its address."), move("packet", "bridge", "tun", "The bridge gives the frame to the tap of the guest.")];
const intoGuest = [move("interrupt", "kvm", "virtio-driver", "KVM puts an interrupt into the guest."), move("packet", "virtqueue", "virtio-driver", "The driver takes the frame from the ring."), move("packet", "virtio-driver", "guest-stack", "The stack of the guest gets the frame.")];

const STEPS: Readonly<Record<GuestPathId, Readonly<Record<GuestSettings["direction"], readonly Step[]>>>> = {
  qemu: {
    send: [...toRing, kick, move("interrupt", "kvm", "qemu", "KVM wakes a thread of QEMU."), move("descriptor", "virtqueue", "qemu", "QEMU reads the descriptor in the memory of the guest."), copy("qemu", "tun", "QEMU writes the frame to the tap, and the kernel copies it."), ...toWire],
    receive: [...fromWire, copy("tun", "qemu", "QEMU reads the tap, and the kernel copies the frame into the buffer of QEMU."), copy("qemu", "virtqueue", "QEMU copies the frame into the memory of the guest."), move("interrupt", "qemu", "kvm", "QEMU tells KVM about the frame."), ...intoGuest],
  },
  vhost: {
    send: [...toRing, kick, move("interrupt", "kvm", "vhost", "KVM wakes the worker of vhost-net."), move("descriptor", "virtqueue", "vhost", "The worker reads the descriptor in the memory of the guest."), copy("vhost", "tun", "The worker copies the frame into a packet of the kernel."), ...toWire],
    receive: [...fromWire, move("packet", "tun", "vhost", "The worker of vhost-net takes the packet of the tap."), copy("vhost", "virtqueue", "The worker copies the frame into the memory of the guest."), move("interrupt", "vhost", "kvm", "The worker tells KVM about the frame."), ...intoGuest],
  },
  "vhost-user": {
    send: [...toRing, move("descriptor", "virtqueue", "vhost-user", "The program polls the ring, thus the driver sends no notification."), copy("vhost-user", "vhost-user", "The program copies the frame into its own buffer, and it finds the port."), move("packet", "vhost-user", "nic", "The program writes the ring of the card in user space."), move("symbols", "nic", "cable", "The card sends the frame.")],
    receive: [move("symbols", "cable", "nic", "The frame comes from the wire."), move("packet", "nic", "vhost-user", "The program polls the ring of the card and takes the frame."), copy("vhost-user", "virtqueue", "The program copies the frame into the memory of the guest."), move("interrupt", "vhost-user", "kvm", "The program tells KVM about the frame."), ...intoGuest],
  },
  vf: {
    send: [
      move("packet", "guest-stack", "vf-driver", "The stack of the guest gives the frame to the driver."),
      move("descriptor", "vf-driver", "tx-ring", "The driver writes a descriptor into a ring in the memory of the guest."),
      move("call", "vf-driver", "vf", "The driver writes the doorbell of the function. The guest does not stop."),
      move("packet", "tx-ring", "vf", "The card reads the frame by DMA. The IOMMU changes the address of the guest to an address of the host.", { via: ["iommu"] }),
      move("packet", "vf", "embedded-switch", "The switch in the card finds the port of the frame."),
      move("symbols", "embedded-switch", "cable", "The card sends the frame."),
    ],
    receive: [
      move("symbols", "cable", "embedded-switch", "The frame comes from the wire, and the switch in the card reads its address."),
      move("packet", "embedded-switch", "vf", "The switch gives the frame to the function of the guest."),
      move("packet", "vf", "rx-ring", "The card writes the frame into the memory of the guest by DMA.", { via: ["iommu"] }),
      move("interrupt", "vf", "vf-driver", "With posted interrupts, the interrupt goes to the guest with no exit."),
      move("packet", "rx-ring", "vf-driver", "The driver takes the frame from the ring."),
      move("packet", "vf-driver", "guest-stack", "The stack of the guest gets the frame."),
    ],
  },
};

/** The counts of one path in one direction. */
export interface GuestCounts {
  readonly copies: number;
  readonly exits: number;
  /** the stack of the host sees the frame, thus its filters operate on it */
  readonly host: boolean;
}

/** This function counts the copies of the host, the stops of the guest, and it tells if the stack of the host sees the frame. */
export const guestCounts = ({ path, direction }: GuestSettings): GuestCounts => {
  const steps = STEPS[path][direction];
  return { copies: steps.filter((step) => (step.copies ?? 0) > 0).length, exits: steps.filter((step) => step.verdict === EXIT).length, host: steps.some((step) => step.to === "bridge") };
};

const times = (count: number): string => (count === 0 ? "no time" : count === 1 ? "one time" : `${count} times`);

/** This function gives the scene and the story of one frame of a guest. */
export const guestOf = (settings: GuestSettings): { readonly scene: Scene; readonly story: Story } => {
  const { copies, exits, host } = guestCounts(settings);
  return {
    scene: guestScene(settings.path),
    story: {
      headline: `The host copies the frame ${times(copies)}, and the guest stops ${times(exits)} for it. ${host ? "The filters of the host see the frame." : "The kernel of the host does not see the frame, thus its filters do not operate on it."}`,
      hops: inSequence(STEPS[settings.path][settings.direction]),
    },
  };
};
