import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import type { ContextFile } from "./locks.ts";

/**
 * This module gives a build the jars of a local folder, thus a build with a warm cache asks Maven Central for nothing.
 * The Dockerfile of a Java client checks each jar against `jars.sha256`, from the cache or from the network. The folder is
 * only a copy of the bytes that the list pins. Thus the tag of an image does not read it.
 */

/** This variable names the folder of the jars. Without it, each build gets its jars from the network. */
export const JARS_VARIABLE = "HARNESS_JARS";

/** This is the name of a list of jars by their SHA-256. */
export const JARS_LIST = "jars.sha256";

/** One jar of a list: its name, its SHA-256 in hex, and its place in the build context. */
export interface JarAt {
  readonly name: string;
  readonly sha256: string;
  readonly at: string;
}

/** The line of one jar: 64 hex digits, two spaces and a file name with no folder. */
const JAR_LINE = /^([0-9a-f]{64}) {2}([A-Za-z0-9][A-Za-z0-9._+-]*\.jar)$/;

/** This function gives each jar of the lists of a build context. A jar goes beside its list: that folder is in each context. */
export const jarsOf = (files: readonly ContextFile[]): JarAt[] =>
  files
    .filter((file) => posix.basename(file.at) === JARS_LIST)
    .flatMap((file) =>
      file.content
        .toString()
        .split(/\r?\n/)
        .flatMap((line) => {
          const match = JAR_LINE.exec(line);
          return match === null ? [] : [{ sha256: match[1]!, name: match[2]!, at: posix.join(posix.dirname(file.at), match[2]!) }];
        }),
    );

/** The jars that a stage took from the folder, and the jars that the build gets from the network. */
export interface StagedJars {
  readonly cached: readonly string[];
  readonly missing: readonly string[];
}

/**
 * This function copies the jars of a build context from a folder into the staged context. It reads each jar and compares
 * its SHA-256 with the list. A jar that is not in the folder, or whose bytes are different, stays out: the build then gets
 * it from the network.
 */
export const stageJars = (context: string, jars: readonly JarAt[], folder: string): StagedJars => {
  const cached: string[] = [];
  const missing: string[] = [];
  for (const { name, sha256, at } of jars) {
    if (digestOf(join(folder, name)) !== sha256) {
      missing.push(name);
      continue;
    }
    mkdirSync(dirname(join(context, at)), { recursive: true });
    copyFileSync(join(folder, name), join(context, at));
    cached.push(name);
  }
  return { cached, missing };
};

/** This function gives the SHA-256 of a file in hex, or undefined when the folder has no such file. */
const digestOf = (path: string): string | undefined => {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};
