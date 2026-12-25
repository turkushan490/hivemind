// R176: the jobs that use the local GPU by themselves (mostly at night) say here when they are working, so they never run
// at the same time: the Model test, the agent test, a training job, the nightly memory run ("Learn about me every
// night") and Night work each look here before they start, and the tests wait (they never cut a training job off).
// A plain list of checks, so none of these modules has to import the others.

const users = new Map<string, () => boolean>();

/** A job that uses the GPU registers how to tell it is working now. `name` is shown: "a training job". */
export function nightGpuUser(name: string, active: () => boolean): void {
  users.set(name, active);
}

/** The first other job that holds the GPU now, or undefined. `self` is left out. */
export function nightGpuBusy(self?: string): string | undefined {
  for (const [name, active] of users) {
    if (name === self) continue;
    try {
      if (active()) return name;
    } catch {
      /* a check that fails says nothing */
    }
  }
  return undefined;
}
