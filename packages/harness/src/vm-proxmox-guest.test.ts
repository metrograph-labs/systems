import { describe, expect, it } from "vitest";
import { machineLife, type ProxmoxCall } from "../vm/proxmox-guest.ts";

/** A model of the API with the replies of Proxmox VE: a request that changes a machine gives the ID of a task. */
const api = (faults: Readonly<Record<string, string>> = {}): { readonly call: ProxmoxCall; readonly sent: string[]; readonly machines: Map<number, string> } => {
  const machines = new Map<number, string>();
  const sent: string[] = [];
  const ends = new Map<string, string>();
  const call: ProxmoxCall = async (method, path, form) => {
    if (path === "/nodes") return [{ node: "guest", status: "online" }];
    if (path === "/nodes/guest/qemu" && method === "GET") return [...machines.keys()].map((vmid) => ({ vmid }));
    const [, task] = /^\/nodes\/guest\/tasks\/(.+)\/status$/.exec(path) ?? [];
    if (task !== undefined) return { status: "stopped", exitstatus: ends.get(decodeURIComponent(task)) };
    if (path.endsWith("/status/current")) return { status: machines.get(100) };
    const step = method === "DELETE" ? "remove" : path === "/nodes/guest/qemu" ? "create" : (path.split("/").at(-1) as string);
    sent.push(step);
    const end = faults[step] ?? "OK";
    if (end === "OK") {
      if (step === "create") machines.set(Number(form?.["vmid"]), form?.["kvm"] === "0" ? "stopped" : "needs KVM");
      if (step === "start") machines.set(100, "running");
      if (step === "stop") machines.set(100, "stopped");
      if (step === "remove") machines.delete(100);
    }
    const id = `UPID:guest:${sent.length}:${step}:root@pam!lab:`;
    ends.set(id, end);
    return id;
  };
  return { call, sent, machines };
};

describe("the life of one machine of Proxmox VE", () => {
  it("creates, starts, stops and removes the machine", async () => {
    const { call, sent, machines } = api();
    expect(Object.keys(await machineLife(call))).toEqual(["create", "start", "stop", "remove"]);
    expect(sent).toEqual(["create", "start", "stop", "remove"]);
    expect(machines.size).toBe(0);
  });

  it("removes the machine after a failed start, and gives the error of the start", async () => {
    const { call, sent, machines } = api({ start: "start failed: QEMU exited with code 1" });
    await expect(machineLife(call)).rejects.toThrow("/status/start ended with start failed: QEMU exited with code 1");
    expect(sent).toEqual(["create", "start", "stop", "remove"]);
    expect(machines.size).toBe(0);
  });

  it("gives the error of the first step when the removal also fails", async () => {
    const { call } = api({ stop: "timeout", remove: "locked" });
    await expect(machineLife(call)).rejects.toThrow("/status/stop ended with timeout");
  });

  it("removes nothing when the create fails", async () => {
    const { call, sent } = api({ create: "unable to create VM 100" });
    await expect(machineLife(call)).rejects.toThrow("unable to create VM 100");
    expect(sent).toEqual(["create"]);
  });
});
