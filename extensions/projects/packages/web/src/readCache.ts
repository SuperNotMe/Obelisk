/**
 * Shares one read per key and runs at most `limit` at a time. A failure reads as null.
 * It is kept when `isPermanent` says a new read cannot succeed, and forgotten otherwise.
 */
export function createReadCache<T>(limit: number, isPermanent: (error: unknown) => boolean) {
  const reads = new Map<string, Promise<T | null>>();
  const waiting: (() => void)[] = [];
  let running = 0;

  const run = async (key: string, load: () => Promise<T>): Promise<T | null> => {
    if (running < limit) running += 1;
    // A finished read hands its slot over, so `running` does not change here.
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await load();
    } catch (error) {
      if (!isPermanent(error)) reads.delete(key);
      return null;
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };

  return (key: string, load: () => Promise<T>): Promise<T | null> => {
    let read = reads.get(key);
    if (!read) {
      read = run(key, load);
      reads.set(key, read);
    }
    return read;
  };
}
