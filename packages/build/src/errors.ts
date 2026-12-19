/** A problem that stops the build. Messages are meant for the deployer. */
export class BuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BuildError';
  }
}

export type Warn = (message: string) => void;
