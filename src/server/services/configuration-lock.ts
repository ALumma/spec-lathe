/**
 * Serializes host configuration mutations (environment/secrets, VM controls)
 * with run start/resume transitions. The lock is process-local because Spec
 * Lathe runs as a single local server process.
 */
export class ConfigurationLock {
  private tail: Promise<void> = Promise.resolve();

  async runExclusive<T>(operation: () => Promise<T> | T): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

/** Process-wide default used when services are constructed without an explicit lock. */
export const defaultConfigurationLock = new ConfigurationLock();
