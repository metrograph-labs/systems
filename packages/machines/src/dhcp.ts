import type { Machine } from "@mark1russell7/automata";
import { machineSchema } from "@mark1russell7/automata/schema";

/**
 * This document is one DHCPv4 client and its lease, from RFC 2131. It is the machine of the
 * specification (Figure 5), not that of one program. A server of DHCP reads the same times from the
 * other side: a lease that no client renews is free after `lease`.
 *
 * - The lease has three timers that start together at the DHCPACK. T1 starts the renewal with the
 *   server of the lease. T2 starts the request to each server. The third timer is the end of the lease,
 *   and the client then stops its use of the address.
 * - The options 58 and 59 of a server replace the defaults of T1 and T2. `t1` and `t2` give them as a part of the lease.
 * - A request with no answer goes out again. Before the lease, the wait doubles from 4 s to 64 s. In
 *   RENEWING and REBINDING, the wait is half of the time that is left, and 60 s or more.
 */
export const DHCP_CLIENT: Machine = machineSchema.parse({
  format: "mark1russell7.machine/1",
  id: "dhcp-client",
  title: "One DHCPv4 client of RFC 2131, and its lease",
  layer: "driver",
  version: "RFC 2131",
  conditions: { family: "IPv4", lease: "a lease with an end. A lease of 0xffffffff seconds has no end, and its timers do not start" },
  sources: [
    { ref: "RFC 2131 section 4.4, Figure 5: the states of a client and its transitions", rung: "normative" },
    { ref: "RFC 2131 section 4.1: the backoff of a retransmission, 4 s, 8 s and more up to 64 s, each with a random part of 1 s on each side", rung: "normative" },
    { ref: "RFC 2131 section 4.4.5: T1 is 0.5 of the lease and T2 is 0.875 of it. A retransmission waits half of the time that is left, and 60 s or more", rung: "normative" },
    { ref: "RFC 2132 sections 9.2, 9.11 and 9.12: the options of the lease time (51), of T1 (58) and of T2 (59)", rung: "normative" },
  ],
  states: {
    INIT: { initial: true, note: "the client has no address" },
    SELECTING: { note: "the client sent DHCPDISCOVER, and it collects the offers" },
    REQUESTING: { note: "the client asks one server for the offered address" },
    "INIT-REBOOT": { initial: true, note: "the client starts with the address of an earlier lease" },
    REBOOTING: { note: "the client asks if its earlier address is still correct" },
    BOUND: { note: "the client uses the address" },
    RENEWING: { note: "the client uses the address, and it asks the server of the lease for more time" },
    REBINDING: { note: "the client uses the address, and it asks each server for more time" },
    RELEASED: { final: true, note: "the client gave the address back" },
  },
  events: {
    "app.start": { kind: "app" },
    "app.release": { kind: "app", note: "the client sends DHCPRELEASE. No answer comes" },
    "app.request": { kind: "app", note: "the client selects an offer, and it sends DHCPREQUEST" },
    "rx.offer": { kind: "rx" },
    "rx.ack": { kind: "rx" },
    "rx.nak": { kind: "rx" },
    "local.conflict": { kind: "local", note: "a different host answers for the address. The client sends DHCPDECLINE, and it waits 10 s or more before it starts again" },
    "local.give-up": { kind: "local", note: "the client stops its retransmissions. The RFC gives 4 of them in 60 s as an example" },
    "timer.retransmit": { kind: "timer" },
    "timer.renew-again": { kind: "timer" },
    "timer.rebind-again": { kind: "timer" },
    "timer.t1": { kind: "timer" },
    "timer.t2": { kind: "timer" },
    "timer.expiry": { kind: "timer" },
  },
  knobs: {
    lease: { key: "option 51, IP address lease time", scope: "server", unit: "s", default: null, note: "the server gives it in the DHCPACK" },
    t1: { key: "option 58, as a part of the lease", scope: "server", unit: "count", default: 0.5 },
    t2: { key: "option 59, as a part of the lease", scope: "server", unit: "count", default: 0.875 },
  },
  timers: {
    retransmit: {
      duration: { expr: "min(4 * pow(2, fired), 64)", unit: "s" },
      lateness: { const: 1, unit: "s" },
      early: { const: 1, unit: "s" },
      arms: ["enter:SELECTING", "enter:REQUESTING", "enter:REBOOTING"],
      cancels: ["rx.offer", "rx.ack", "rx.nak"],
      fires: "timer.retransmit",
      backoff: { resets: ["enter:SELECTING", "enter:REQUESTING", "enter:REBOOTING"] },
      note: "the random part is uniform from -1 s to 1 s",
    },
    t1: { duration: { expr: "lease * t1", unit: "s" }, arms: ["enter:BOUND"], cancels: ["rx.nak"], fires: "timer.t1", note: "a client can add a random part, so that the clients of one start do not renew together" },
    t2: { duration: { expr: "lease * t2", unit: "s" }, arms: ["enter:BOUND"], cancels: ["rx.nak"], fires: "timer.t2" },
    expiry: { duration: { knob: "lease", unit: "s" }, arms: ["enter:BOUND"], cancels: ["rx.nak"], fires: "timer.expiry", note: "the lease counts from the send of the DHCPREQUEST, thus the end comes at this time or before it" },
    renew: {
      duration: { expr: "max(60, lease * (t2 - t1) / pow(2, fired + 1))", unit: "s" },
      arms: ["enter:RENEWING"],
      cancels: ["rx.ack", "rx.nak", "timer.t2"],
      fires: "timer.renew-again",
      backoff: { resets: ["enter:RENEWING"] },
      note: "half of the time that is left before T2, and 60 s or more",
    },
    rebind: {
      duration: { expr: "max(60, lease * (1 - t2) / pow(2, fired + 1))", unit: "s" },
      arms: ["enter:REBINDING"],
      cancels: ["rx.ack", "rx.nak", "timer.expiry"],
      fires: "timer.rebind-again",
      backoff: { resets: ["enter:REBINDING"] },
      note: "half of the time that is left before the end of the lease, and 60 s or more",
    },
  },
  transitions: [
    { id: "dhcp.discover", from: "INIT", to: "SELECTING", on: "app.start", emits: ["tx.discover"], source: "RFC 2131 4.4.1" },
    { id: "dhcp.offer", from: "SELECTING", to: "SELECTING", on: "rx.offer", source: "RFC 2131 4.4.1" },
    { id: "dhcp.select", from: "SELECTING", to: "REQUESTING", on: "app.request", emits: ["tx.request"], source: "RFC 2131 4.4.1" },
    { id: "dhcp.retransmit-selecting", from: "SELECTING", to: "SELECTING", on: "timer.retransmit", timer: "retransmit", emits: ["tx.discover"], source: "RFC 2131 4.1" },
    { id: "dhcp.retransmit-requesting", from: "REQUESTING", to: "REQUESTING", on: "timer.retransmit", timer: "retransmit", emits: ["tx.request"], source: "RFC 2131 4.1" },
    { id: "dhcp.retransmit-rebooting", from: "REBOOTING", to: "REBOOTING", on: "timer.retransmit", timer: "retransmit", emits: ["tx.request"], source: "RFC 2131 4.1" },
    { id: "dhcp.reboot", from: "INIT-REBOOT", to: "REBOOTING", on: "app.start", emits: ["tx.request"], source: "RFC 2131 4.4.2" },
    { id: "dhcp.ack", from: ["REQUESTING", "REBOOTING", "RENEWING", "REBINDING"], to: "BOUND", on: "rx.ack", source: "RFC 2131 4.4, Figure 5" },
    { id: "dhcp.nak", from: ["REQUESTING", "REBOOTING", "RENEWING", "REBINDING"], to: "INIT", on: "rx.nak", source: "RFC 2131 4.4, Figure 5" },
    { id: "dhcp.give-up", from: ["SELECTING", "REQUESTING", "REBOOTING"], to: "INIT", on: "local.give-up", source: "RFC 2131 3.1, step 5" },
    { id: "dhcp.decline", from: "BOUND", to: "INIT", on: "local.conflict", emits: ["tx.decline"], source: "RFC 2131 3.1, step 5" },
    { id: "dhcp.t1", from: "BOUND", to: "RENEWING", on: "timer.t1", timer: "t1", emits: ["tx.request"], source: "RFC 2131 4.4.5" },
    { id: "dhcp.renew-again", from: "RENEWING", to: "RENEWING", on: "timer.renew-again", timer: "renew", emits: ["tx.request"], source: "RFC 2131 4.4.5" },
    { id: "dhcp.t2", from: "RENEWING", to: "REBINDING", on: "timer.t2", timer: "t2", emits: ["tx.request"], source: "RFC 2131 4.4.5" },
    { id: "dhcp.rebind-again", from: "REBINDING", to: "REBINDING", on: "timer.rebind-again", timer: "rebind", emits: ["tx.request"], source: "RFC 2131 4.4.5" },
    { id: "dhcp.expiry", from: "REBINDING", to: "INIT", on: "timer.expiry", timer: "expiry", note: "the client stops each use of the address at once", source: "RFC 2131 4.4.5" },
    { id: "dhcp.release", from: ["BOUND", "RENEWING", "REBINDING"], to: "RELEASED", on: "app.release", emits: ["tx.release"], source: "RFC 2131 4.4.6" },
  ],
});
