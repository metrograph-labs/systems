/**
 * This module gives the command that a `fin` fault starts in the container of a server with more
 * than one process. The command stops each process of the server with SIGKILL.
 *
 * The processes of a server watch each other. A backend of PostgreSQL waits on the death of its
 * postmaster too, and it then sends FATAL 57P01 before it closes its socket (PostgreSQL 17.11,
 * src/backend/libpq/be-secure.c:234-237). A loop that sends one SIGKILL after the other thus races.
 * A backend that lives a moment longer than its postmaster sends a message. The peer then gets a
 * server that shuts down, not a server that is gone.
 */

/**
 * This function gives the command that stops each process of a container with a name, as one act.
 * SIGSTOP goes to each process first. A stopped process cannot see the death of another one, and
 * SIGKILL ends it with no more work. The kernel then closes each socket, with no message before it.
 * The name is the one in `/proc/<pid>/comm`, which holds at most 15 characters, or the file name of
 * the first argument. A program can change the first one: Node calls its main thread `node-MainThread`.
 * The shell reads the two files itself. It starts a program only for a process with the name in its command
 * line. Thus a machine with many processes does not make the search slow.
 */
export const killOf = (program: string): readonly string[] => {
  if (!/^[\w.-]{1,15}$/.test(program)) throw new Error(`"${program}" is not the name of a process in /proc/<pid>/comm`);
  const read = (file: string): string => `line=; { read -r line < "$p/${file}"; } 2>/dev/null`;
  // `read` drops the zero bytes between the arguments. Thus only a command line that has the name somewhere needs the exact look
  const first = `case "$line" in *${program}*) first=$({ tr '\\000' '\\n' < "$p/cmdline" | head -n 1; } 2>/dev/null); [ "\${first##*/}" = ${program} ];; *) false;; esac`;
  const named = `pids=; for p in /proc/[0-9]*; do ${read("comm")}; [ "$line" = ${program} ] || { ${read("cmdline")}; ${first}; } && pids="$pids \${p#/proc/}"; done`;
  return ["sh", "-c", `${named}; [ -z "$pids" ] || { kill -STOP $pids; kill -KILL $pids; }; true`];
};
