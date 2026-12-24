export function createLatestOnly() {
  let generation = 0;
  async function run<T>(work: () => Promise<T>): Promise<T | undefined> {
    const current = ++generation;
    try {
      const result = await work();
      return current === generation ? result : undefined;
    } catch (error) {
      if (current !== generation) return undefined;
      throw error;
    }
  }
  return Object.assign(run, { invalidate: () => { generation++; } });
}
