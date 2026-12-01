/** Only ESRCH establishes that another process no longer owns its work. */
export function processIsGone(pid: number) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}
