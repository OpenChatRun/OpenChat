/** Where an unexpected error happened: a route as it is written, or a job's type. Never an address, an ID or content. */
export interface FaultSource {
  area: 'request' | 'job';
  name: string;
}

/** Told of errors that nothing expected, by a deployment built on this one, such as OpenChat Cloud. It must not throw. */
export type FaultReporter = (error: Error, source: FaultSource) => void;
