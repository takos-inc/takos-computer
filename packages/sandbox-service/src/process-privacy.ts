import { dlopen, FFIType } from "bun:ffi";

const PR_GET_DUMPABLE = 3;
const PR_SET_DUMPABLE = 4;

type Prctl = (
  option: number,
  arg2: bigint,
  arg3: bigint,
  arg4: bigint,
  arg5: bigint,
) => number;

function withPrctl<T>(run: (prctl: Prctl) => T): T {
  const libc = dlopen("libc.so.6", {
    prctl: {
      args: [FFIType.i32, FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64],
      returns: FFIType.i32,
    },
  });
  try {
    return run(libc.symbols.prctl as Prctl);
  } finally {
    libc.close();
  }
}

/** Prevent same-UID command processes from reading this control process via procfs. */
export function protectProcessFromSameUidInspection(): boolean {
  if (process.platform !== "linux") return false;

  return withPrctl((prctl) => {
    if (prctl(PR_SET_DUMPABLE, 0n, 0n, 0n, 0n) !== 0) {
      throw new Error("Could not disable same-UID process inspection");
    }
    if (prctl(PR_GET_DUMPABLE, 0n, 0n, 0n, 0n) !== 0) {
      throw new Error("Same-UID process inspection protection did not persist");
    }
    return true;
  });
}
