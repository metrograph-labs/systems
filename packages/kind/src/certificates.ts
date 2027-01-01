import type { Quantity } from "@mark1russell7/quantity";
import { valueIn } from "@mark1russell7/quantity";
import type { KindCell, KindRun } from "./cell.ts";
import type { LeafCertificate } from "./istio.ts";

/**
 * This module judges the lifetime of the workload certificates of a run (T15). It reads only the
 * record, thus a browser can use it too.
 */

/** This time is how far the CA of istiod backdates a certificate: ClockSkewGracePeriod (generate_cert.go of Istio 1.31.3, lines 285 and 339–351). */
export const CA_BACKDATE: Quantity = { value: 120, unit: "s" };

/** This function gives the lifetime that a cell asks for its workload certificates, in seconds: SECRET_TTL of ztunnel. It is null when the cell sets none in seconds. */
const lifetimeOf = (cell: Pick<KindCell, "mesh">): number | null => {
  const ttl = /^(\d+)s$/.exec(cell.mesh?.ztunnel?.["SECRET_TTL"] ?? "")?.[1];
  return ttl === undefined ? null : Number(ttl);
};

/** A certificates line is one read of the leaf certificates of the ztunnel pods. A failed read has its error in place of them. */
interface CertificatesLine {
  readonly ev: string;
  readonly certificates?: readonly LeafCertificate[];
  readonly error?: string;
}

/**
 * This function tells what is wrong with the certificates of a run of a certificate expiry, or null.
 * The CA signs the lifetime that ztunnel asks for and backdates the start. Thus the validity of each leaf
 * is the lifetime of the cell and `CA_BACKDATE`. The first read is the evidence of the certificates in use
 * at the fault, thus a run without it does not agree. A later read can fail. Each other trigger gives null.
 */
export const certificateProblem = (cell: Pick<KindCell, "mesh" | "trigger">, run: Pick<KindRun, "lines">): string | null => {
  if (cell.trigger.kind !== "certificate-expiry") return null;
  const lifetime = lifetimeOf(cell);
  if (lifetime === null) return "the cell gives no SECRET_TTL of ztunnel in seconds, thus no lifetime to compare";
  const reads = (run.lines as readonly CertificatesLine[]).filter((line) => line.ev === "certificates");
  const first = reads[0];
  if (first === undefined) return "the run has no read of the certificates at the fault";
  if (first.error !== undefined) return `the read of the certificates at the fault failed: ${first.error}`;
  // an identity with no chain yet has no times
  const timed = (line: CertificatesLine) => (line.certificates ?? []).filter((leaf) => leaf.from !== null && leaf.to !== null);
  if (timed(first).length === 0) return "no ztunnel had a certificate at the fault";
  for (const leaf of reads.flatMap(timed)) {
    const signed = (Date.parse(leaf.to!) - Date.parse(leaf.from!)) / 1000 - valueIn(CA_BACKDATE, "s");
    if (signed !== lifetime) return `the certificate of ${leaf.identity} on ${leaf.pod} has a lifetime of ${signed} s, not the ${lifetime} s of the cell`;
  }
  return null;
};
