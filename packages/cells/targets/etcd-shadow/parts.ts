// The parts of the agreement test of Shadow that operate no program. arms.ts uses them, and the unit tests read them.

/** The count of leases of each arm. shadow.yaml has the same count. */
export const ARM_LEASES = 60;

const CALL = `	if err := kac.SetKeepAlivePeriod(30 * time.Second); err != nil {
		return nil, fmt.Errorf("SetKeepAlivePeriod failed, %w", err)
	}
`;

/**
 * This function removes the keep-alive period from the listener of etcd. Shadow does not have that socket
 * option, and the example of Shadow removes the same call. Each arm uses this binary, thus the change is not
 * a difference between the arms.
 */
export const withoutKeepAlivePeriod = (source: string): string => {
  if (source.split(CALL).length !== 2) throw new Error("keepalive_listener.go does not have the call that this function removes");
  return source.replace(CALL, "").replace('	"time"\n', "");
};
